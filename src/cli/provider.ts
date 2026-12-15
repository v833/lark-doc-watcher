import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AgyAdapter } from "./agy-adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { PiAdapter } from "./pi-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { runCli } from "./runner.js";
import { resolveCliCommand } from "./command-resolver.js";
import type { CliAdapter, CliEngineId } from "./types.js";
import type { CommentExecutor } from "../core/task-executor.js";
import type { LarkWatcherConfig } from "../config.js";

export interface AgentProvider {
  execute: CommentExecutor;
  unavailable: (message: string) => boolean;
  healthCheck(): Promise<boolean>;
}
export function createProvider(
  config: LarkWatcherConfig,
  id: CliEngineId,
): AgentProvider {
  const adapterFor = (session: boolean): CliAdapter =>
    ({
      agy: () => new AgyAdapter(),
      claude: () => new ClaudeAdapter(),
      codex: () => new CodexAdapter(),
      pi: () =>
        new PiAdapter({
          reuseSession: session,
          sessionDir: join(dirname(config.statePath), "pi-sessions"),
        }),
    })[id]();
  const adapter = adapterFor(config.reuseSession);
  return {
    unavailable: (message) => adapter.isSessionUnavailable?.(message) ?? false,
    async healthCheck() {
      const cli = resolveCliCommand(adapter.command);
      try {
        await promisify(execFile)(
          cli.command,
          [...cli.argsPrefix, "--version"],
          { timeout: 5000 },
        );
        return true;
      } catch {
        return false;
      }
    },
    execute(request) {
      const { botConfig: bot } = request;
      const flags = bot.model ? ["--model", bot.model] : [];
      if (bot.thinking) {
        if (id === "codex")
          flags.push("-c", `model_reasoning_effort="${bot.thinking}"`);
        else flags.push(id === "pi" ? "--thinking" : "--effort", bot.thinking);
      }
      return runCli({
        adapter: adapterFor(
          config.reuseSession && bot.session?.scope !== "none",
        ),
        flags,
        prompt: request.prompt,
        cwd: request.cwd,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        sessionId: request.sessionId,
        safeToRetry: false,
        onEvent: (event) => {
          if (event.type === "tool_start" || event.type === "tool_end")
            request.onTool?.();
        },
        env: {
          ...(bot.proxy
            ? {
                HTTP_PROXY: bot.proxy,
                HTTPS_PROXY: bot.proxy,
                ALL_PROXY: bot.proxy,
              }
            : {}),
          ...(id === "pi"
            ? {
                WATCHER_LARK_PROFILE: bot.larkProfile,
                WATCHER_LARK_DOC: request.comment.fileToken,
              }
            : {}),
        },
      });
    },
  };
}
