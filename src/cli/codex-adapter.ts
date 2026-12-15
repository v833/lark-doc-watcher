/**
 * Codex Headless 适配器（参照 agent-os src/cli/codex-adapter.ts）：
 * 使用 `codex exec --json -` 从 stdin 读取提示词，避免 Windows 命令行长度限制。
 */
import type { CliAdapter, CliEvent, CliRunStats } from "./types.js";

interface CodexEvent {
  type?: unknown;
  thread_id?: unknown;
  item?: unknown;
  error?: unknown;
  message?: unknown;
  usage?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function parseStats(usage: unknown): CliRunStats | undefined {
  if (!isRecord(usage)) return undefined;
  const inputTokens = asNumber(usage.input_tokens);
  const outputTokens = asNumber(usage.output_tokens);
  const cacheReadTokens = asNumber(usage.cached_input_tokens);
  const totalTokens =
    inputTokens === undefined && outputTokens === undefined
      ? undefined
      : (inputTokens ?? 0) + (outputTokens ?? 0);
  if (
    totalTokens === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  };
}

export class CodexAdapter implements CliAdapter {
  readonly id = "codex" as const;
  readonly command = "codex";
  readonly displayName = "Codex";
  readonly promptTransport = "stdin" as const;
  readonly retryOnDisconnect = true;

  buildArgs(_prompt: string): string[] {
    return [
      "exec",
      "--json",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-",
    ];
  }

  buildResumeArgs(_prompt: string, sessionId: string): string[] {
    return [
      "exec",
      "resume",
      "--json",
      "-c",
      'sandbox_mode="read-only"',
      "--skip-git-repo-check",
      sessionId,
      "-",
    ];
  }

  isSessionUnavailable(message: string): boolean {
    const text = message.toLowerCase();
    return (
      /(?:thread|session|conversation)[^\n]*(?:not found|could not find|does not exist|expired|invalid|unknown)/.test(
        text,
      ) || /no (?:such )?(?:thread|session|conversation)\b/.test(text)
    );
  }

  parseEvents(line: string): CliEvent[] {
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      return [];
    }

    if (!isRecord(event)) return [];
    if (event.type === "turn.started") return [{ type: "turn_start" }];
    if (event.type === "turn.cancelled" || event.type === "turn.aborted") {
      return [{ type: "error", cancelled: true, message: "Codex 已取消" }];
    }
    if (
      event.type === "thread.started" &&
      typeof event.thread_id === "string"
    ) {
      return [{ type: "session", sessionId: event.thread_id }];
    }

    if (event.type === "turn.failed" || event.type === "error") {
      const message =
        typeof event.message === "string"
          ? event.message
          : isRecord(event.error) && typeof event.error.message === "string"
            ? event.error.message
            : "Codex 执行失败";
      return [{ type: "error", message }];
    }

    if (event.type === "turn.completed") {
      const stats = parseStats(event.usage);
      return [
        {
          type: "result",
          answer: "",
          complete: true,
          ...(stats ? { stats } : {}),
        },
      ];
    }

    if (!isRecord(event.item)) return [];
    const item = event.item;
    if (
      event.type === "item.completed" &&
      item.type === "agent_message" &&
      typeof item.text === "string"
    ) {
      return [{ type: "result", answer: item.text, complete: false }];
    }

    if (typeof item.id === "string" && event.type === "item.started") {
      const toolName = typeof item.type === "string" ? item.type : "tool";
      return [
        {
          type: "tool_start",
          toolUseId: item.id,
          toolName,
          label: `执行 ${toolName}`,
        },
      ];
    }

    if (typeof item.id === "string" && event.type === "item.completed") {
      const exitCode = asNumber(item.exit_code);
      return [
        {
          type: "tool_end",
          toolUseId: item.id,
          failed:
            item.status === "failed" ||
            (exitCode !== undefined && exitCode !== 0),
        },
      ];
    }

    return [];
  }
}
