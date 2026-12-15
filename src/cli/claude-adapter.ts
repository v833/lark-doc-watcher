/**
 * Claude Code Headless 适配器（参照 agent-os src/cli/claude-adapter.ts）：
 * 通过 stdin 传递提示词（避免 Windows 32KB 命令行长度限制），解析 stream-json 事件。
 */
import type { CliAdapter, CliEvent, CliRunStats } from "./types.js";

interface ClaudeEvent {
  type?: unknown;
  subtype?: unknown;
  is_error?: unknown;
  result?: unknown;
  session_id?: unknown;
  duration_ms?: unknown;
  num_turns?: unknown;
  usage?: unknown;
  message?: unknown;
}

interface ClaudeContentBlock {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  is_error?: unknown;
}

const TOOL_LABELS: Record<string, string> = {
  Bash: "运行命令",
  Edit: "修改文件",
  Glob: "查找文件",
  Grep: "搜索代码",
  Read: "读取文件",
  WebFetch: "读取网页",
  WebSearch: "搜索资料",
  Write: "写入文件",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function messageBlocks(message: unknown): ClaudeContentBlock[] {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content.filter(isRecord);
}

function parseStats(event: ClaudeEvent): CliRunStats | undefined {
  const usage = isRecord(event.usage) ? event.usage : {};
  const inputTokens = asNumber(usage.input_tokens);
  const outputTokens = asNumber(usage.output_tokens);
  const cacheReadTokens = asNumber(usage.cache_read_input_tokens);
  const cacheCreationTokens = asNumber(usage.cache_creation_input_tokens);
  const tokenValues = [
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
  ].filter((v): v is number => v !== undefined);
  const stats: CliRunStats = {
    durationMs: asNumber(event.duration_ms),
    turns: asNumber(event.num_turns),
    totalTokens: tokenValues.length
      ? tokenValues.reduce((sum, v) => sum + v, 0)
      : undefined,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
  };
  return Object.values(stats).some((v) => v !== undefined) ? stats : undefined;
}

export class ClaudeAdapter implements CliAdapter {
  readonly id = "claude" as const;
  readonly command = "claude";
  readonly displayName = "Claude Code";
  readonly promptTransport = "stdin" as const;

  buildArgs(_prompt: string): string[] {
    // 提示词由 Runner 写入 stdin（UTF-8），绕过 Windows 32KB 命令行长度上限。
    return [
      "--tools",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
    ];
  }

  buildResumeArgs(prompt: string, sessionId: string): string[] {
    return ["--resume", sessionId, ...this.buildArgs(prompt)];
  }

  isSessionUnavailable(message: string): boolean {
    const text = message.toLowerCase();
    return (
      /(?:session|conversation)[^\n]*(?:not found|could not find|does not exist|expired|invalid|unknown)/.test(
        text,
      ) || /no (?:such )?(?:session|conversation)\b/.test(text)
    );
  }

  parseEvents(line: string): CliEvent[] {
    let event: ClaudeEvent;
    try {
      event = JSON.parse(line) as ClaudeEvent;
    } catch {
      return [];
    }

    if (!isRecord(event)) return [];
    const sessionId =
      typeof event.session_id === "string" ? event.session_id : undefined;

    if (event.type === "system" && event.subtype === "init" && sessionId) {
      return [{ type: "session", sessionId }];
    }

    if (event.type === "assistant") {
      return messageBlocks(event.message).flatMap((block): CliEvent[] => {
        if (
          block.type !== "tool_use" ||
          typeof block.id !== "string" ||
          typeof block.name !== "string"
        ) {
          return [];
        }
        return [
          {
            type: "tool_start",
            toolUseId: block.id,
            toolName: block.name,
            label: TOOL_LABELS[block.name] ?? `调用 ${block.name}`,
          },
        ];
      });
    }

    if (event.type === "user") {
      return messageBlocks(event.message).flatMap((block): CliEvent[] => {
        if (
          block.type !== "tool_result" ||
          typeof block.tool_use_id !== "string"
        ) {
          return [];
        }
        return [
          {
            type: "tool_end",
            toolUseId: block.tool_use_id,
            failed: block.is_error === true,
          },
        ];
      });
    }

    if (event.type !== "result") return [];

    if (
      event.is_error ||
      (event.subtype !== undefined && event.subtype !== "success")
    ) {
      return [
        {
          type: "error",
          cancelled: /cancel|abort/i.test(String(event.subtype)),
          message:
            typeof event.result === "string"
              ? event.result
              : "Claude Code 执行失败",
          ...(sessionId ? { sessionId } : {}),
        },
      ];
    }

    if (typeof event.result !== "string") return [];
    const stats = parseStats(event);
    return [
      {
        type: "result",
        answer: event.result,
        complete: true,
        ...(sessionId ? { sessionId } : {}),
        ...(stats ? { stats } : {}),
      },
    ];
  }
}
