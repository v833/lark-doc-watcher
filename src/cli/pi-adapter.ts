/** Pi 非交互 JSONL 模式：只加载监听器的文档工具，不给评论开放本机 shell。 */
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { CliAdapter, CliEvent, CliRunStats } from "./types.js";

// npm run dev 运行 tsx 源码，构建后则与 dist/cli 下的 JS 文件相邻。
const docToolPath = fileURLToPath(
  new URL(
    import.meta.url.endsWith(".ts") ? "./pi-doc-tool.ts" : "./pi-doc-tool.js",
    import.meta.url,
  ),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseStats(messages: unknown[]): CliRunStats {
  const assistants = messages
    .filter(isRecord)
    .filter((m) => m.role === "assistant");
  const stats: CliRunStats = { turns: assistants.length };
  for (const message of assistants) {
    const usage = message.usage;
    if (!isRecord(usage)) continue;
    for (const [source, target] of [
      ["input", "inputTokens"],
      ["output", "outputTokens"],
      ["cacheRead", "cacheReadTokens"],
      ["cacheWrite", "cacheCreationTokens"],
      ["totalTokens", "totalTokens"],
    ] as const) {
      const value = usage[source];
      if (typeof value === "number")
        stats[target] = (stats[target] ?? 0) + value;
    }
  }
  return stats;
}

export class PiAdapter implements CliAdapter {
  readonly id = "pi" as const;
  readonly command = "pi";
  readonly displayName = "Pi";
  readonly promptTransport = "stdin" as const;

  constructor(
    private readonly options: {
      sessionDir?: string;
      reuseSession?: boolean;
    } = {},
  ) {}

  buildArgs(_prompt: string): string[] {
    const args = [
      "-p",
      "--mode",
      "json",
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-builtin-tools",
      "-e",
      docToolPath,
      "--tools",
      "lark_doc",
    ];
    if (this.options.reuseSession === false) args.push("--no-session");
    else if (this.options.sessionDir)
      args.push("--session-dir", this.options.sessionDir);
    return args;
  }

  buildResumeArgs(prompt: string, sessionId: string): string[] {
    const args = this.buildArgs(prompt);
    if (this.options.reuseSession === false) return args;
    // --session 也接受路径和短前缀；只允许 Pi 生成的完整会话 ID。
    if (!z.uuid().safeParse(sessionId).success) {
      throw new Error("Invalid Pi session ID");
    }
    return [...args, "--session", sessionId];
  }

  isSessionUnavailable(message: string): boolean {
    return /^(?:error:\s*)?(?:no session found matching\b|invalid pi session id\b|session not found\b)/im.test(
      message,
    );
  }

  parseEvents(line: string): CliEvent[] {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isRecord(event)) return [];
    if (event.type === "auto_retry_start") return [{ type: "retry" }];
    if (event.type === "session" && typeof event.id === "string") {
      return this.options.reuseSession === false
        ? []
        : [{ type: "session", sessionId: event.id }];
    }
    if (typeof event.toolCallId === "string") {
      if (
        event.type === "tool_execution_start" &&
        typeof event.toolName === "string"
      ) {
        return [
          {
            type: "tool_start",
            toolUseId: event.toolCallId,
            toolName: event.toolName,
            label: `调用 ${event.toolName}`,
          },
        ];
      }
      if (event.type === "tool_execution_end") {
        return [
          {
            type: "tool_end",
            toolUseId: event.toolCallId,
            failed: event.isError === true,
          },
        ];
      }
    }

    // message_end 还包含用户消息、阶段性说明和工具结果，不能直接回写评论。
    if (event.type !== "agent_end" || !Array.isArray(event.messages)) return [];
    const last: unknown = event.messages.at(-1);
    if (!isRecord(last) || last.role !== "assistant") {
      return [{ type: "error", message: "Pi 未返回最终回答" }];
    }
    if (last.stopReason !== "stop") {
      return [
        {
          type: "error",
          cancelled: last.stopReason === "aborted",
          message:
            typeof last.errorMessage === "string" && last.errorMessage
              ? last.errorMessage
              : `Pi 未正常完成（${last.stopReason ?? "unknown"}）`,
        },
      ];
    }
    const blocks: unknown[] = Array.isArray(last.content) ? last.content : [];
    const answer = blocks
      .filter(isRecord)
      .filter(
        (block) => block.type === "text" && typeof block.text === "string",
      )
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (!answer) return [{ type: "error", message: "Pi 最终回答无文本" }];
    return [
      {
        type: "result",
        answer,
        complete: true,
        stats: parseStats(event.messages),
      },
    ];
  }
}
