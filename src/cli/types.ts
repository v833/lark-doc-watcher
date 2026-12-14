/**
 * CLI 执行引擎抽象（参照 agent-os src/cli/types.ts）：
 * 支持 claude / codex / agy 三个引擎、首次/续聊参数构造、流式 JSONL 事件解析。
 */

export type CliEngineId = "claude" | "codex" | "agy";

export interface CliRunStats {
  durationMs?: number;
  turns?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export type CliEvent =
  | { type: "session"; sessionId: string }
  | {
      type: "tool_start";
      toolUseId: string;
      toolName: string;
      label: string;
      detail?: string;
    }
  | { type: "tool_end"; toolUseId: string; failed?: boolean }
  | {
      type: "result";
      answer: string;
      complete: boolean;
      sessionId?: string;
      stats?: CliRunStats;
    }
  | { type: "error"; message: string; sessionId?: string };

export interface CliRunResult {
  answer: string;
  sessionId?: string;
  stats?: CliRunStats;
}

export interface CliAdapter {
  readonly id: CliEngineId;
  readonly command: string;
  readonly displayName: string;
  /** 提示词传递方式：stdin（claude/codex，避开 Windows 32KB 命令行限制）或 arg（agy -p）。 */
  readonly promptTransport: "stdin" | "arg";
  /** 瞬时上游断流时是否允许有限退避重试（如 Codex）。 */
  readonly retryOnDisconnect?: boolean;
  buildArgs(prompt: string): string[];
  buildResumeArgs(prompt: string, sessionId: string): string[];
  isSessionUnavailable?(message: string): boolean;
  parseEvents(line: string): CliEvent[];
}
