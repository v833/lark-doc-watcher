/**
 * Antigravity CLI (agy) 协议适配器（参照 agent-os src/cli/agy-adapter.ts）：
 * 兼容 agy 1.1.x stream-json 输出协议，支持首次执行与 --conversation 续聊。
 */
import type { CliAdapter, CliEvent, CliRunStats } from "./types.js";

interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

interface AgyStepUpdate {
  conversation_id?: string;
  step_index?: number;
  state?: string;
  tool_name?: string;
  tool_info?: { name?: string };
}

interface AgyEvent {
  event?: string;
  conversation_id?: string;
  step_update?: AgyStepUpdate;
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    usage?: AgyUsage;
    error?: string;
  };
  error?: string;
}

function parseUsage(usage: AgyUsage | undefined): CliRunStats | undefined {
  if (!usage) return undefined;
  return {
    ...(usage.input_tokens !== undefined
      ? { inputTokens: usage.input_tokens }
      : {}),
    ...(usage.output_tokens !== undefined
      ? { outputTokens: usage.output_tokens }
      : {}),
    ...(usage.total_tokens !== undefined
      ? { totalTokens: usage.total_tokens }
      : {}),
    ...(usage.cache_read_tokens !== undefined
      ? { cacheReadTokens: usage.cache_read_tokens }
      : {}),
  };
}

export class AgyAdapter implements CliAdapter {
  readonly id = "agy" as const;
  readonly command = "agy";
  readonly displayName = "Antigravity";
  readonly promptTransport = "arg" as const;

  constructor(
    private readonly printTimeout = process.env.AGY_PRINT_TIMEOUT?.trim() ||
      "15m",
  ) {}

  buildArgs(prompt: string): string[] {
    return [
      "--print-timeout",
      this.printTimeout,
      "--mode",
      "plan",
      "--sandbox",
      "--disable-slash-commands",
      "-p",
      prompt,
      "--output-format",
      "stream-json",
    ];
  }

  buildResumeArgs(prompt: string, sessionId: string): string[] {
    return ["--conversation", sessionId, ...this.buildArgs(prompt)];
  }

  isSessionUnavailable(message: string): boolean {
    const text = message.toLowerCase();
    return (
      /(?:session|conversation)[^\n]*(?:not found|could not find|does not exist|expired|invalid|unknown)/.test(
        text,
      ) || /no (?:such |active )?(?:session|conversation)\b/.test(text)
    );
  }

  parseEvents(line: string): CliEvent[] {
    let raw: AgyEvent;
    try {
      raw = JSON.parse(line) as AgyEvent;
    } catch {
      return [];
    }

    if (!raw || typeof raw !== "object") return [];
    const events: CliEvent[] = [];
    const sessionId =
      raw.conversation_id ??
      raw.result?.conversation_id ??
      raw.step_update?.conversation_id;

    if (raw.event === "init" && sessionId) {
      events.push({ type: "session", sessionId });
    }

    if (raw.event === "step_update" && raw.step_update) {
      const step = raw.step_update;
      const toolName = step.tool_name ?? step.tool_info?.name;
      if (toolName) {
        const toolUseId = `step-${step.step_index ?? "unknown"}`;
        if (step.state === "DONE") {
          events.push({ type: "tool_end", toolUseId, failed: false });
        } else {
          events.push({
            type: "tool_start",
            toolUseId,
            toolName,
            label: `调用 ${toolName}`,
          });
        }
      }
    }

    if (raw.event === "result" && raw.result) {
      const result = raw.result;
      const errorMessage = result.error ?? raw.error;
      if (
        errorMessage ||
        !/^(success|completed)$/i.test(result.status ?? "") ||
        typeof result.response !== "string"
      ) {
        events.push({
          type: "error",
          cancelled: /cancel|abort/i.test(result.status ?? ""),
          message:
            errorMessage ?? `agy 执行未完成（${result.status ?? "failed"}）`,
          ...(sessionId ? { sessionId } : {}),
        });
      } else {
        const stats = parseUsage(result.usage);
        events.push({
          type: "result",
          answer: result.response ?? "",
          complete: true,
          ...(sessionId ? { sessionId } : {}),
          ...(stats ? { stats } : {}),
        });
      }
    } else if (raw.error) {
      events.push({
        type: "error",
        message: raw.error,
        ...(sessionId ? { sessionId } : {}),
      });
    }

    return events;
  }
}
