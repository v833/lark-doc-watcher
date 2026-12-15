/**
 * 通用 Headless CLI Runner（参照 agent-os src/cli/runner.ts）：
 * 负责子进程启动（shell=false）、stdin 喂入提示词、JSONL 事件流汇总、超时控制、
 * 取消清理与 Codex 瞬时断流退避重试。
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolveCliCommand } from "./command-resolver.js";
import { stopProcessTree } from "./process-tree.js";
import type { CliAdapter, CliEvent, CliRunResult } from "./types.js";

const TRANSIENT_RETRY_DELAYS_MS = [1_000, 2_000, 3_000] as const;

export interface RunCliOptions {
  adapter: CliAdapter;
  prompt: string;
  cwd: string;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: CliEvent) => void;
  env?: Record<string, string>;
  safeToRetry?: boolean;
  flags?: string[];
}

function isTransientDisconnect(message: string): boolean {
  return /stream disconnected before completion|upstream request failed/i.test(
    message,
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("执行已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("执行已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function runSingleAttempt(options: RunCliOptions): Promise<CliRunResult> {
  const { adapter, prompt, cwd, sessionId, signal, onEvent, env } = options;
  const timeoutMs = options.timeoutMs ?? 300_000;

  if (signal?.aborted) {
    return Promise.reject(new Error(`${adapter.displayName} 执行已取消`));
  }

  const executable = resolveCliCommand(adapter.command);
  const args = sessionId
    ? adapter.buildResumeArgs(prompt, sessionId)
    : adapter.buildArgs(prompt);
  const useStdin = adapter.promptTransport === "stdin";
  if (!useStdin && process.platform === "win32") {
    const totalChars = [
      ...executable.argsPrefix,
      ...(options.flags ?? []),
      ...args,
    ].reduce((sum, arg) => sum + arg.length + 1, 0);
    // Windows CreateProcess 命令行上限 32767 字符，超出时给出明确报错而非 spawn 失败。
    if (totalChars > 30_000) {
      return Promise.reject(
        new Error(
          `${adapter.displayName} 的提示词以命令行参数传递（${totalChars} 字符），超过 Windows 约 32K 字符上限；请精简文档/评论内容，或改用 stdin 模式的引擎（claude / codex / pi）`,
        ),
      );
    }
  }

  return new Promise<CliRunResult>((resolve, reject) => {
    const child = spawn(
      executable.command,
      [...executable.argsPrefix, ...(options.flags ?? []), ...args],
      {
        cwd,
        stdio: useStdin
          ? (["pipe", "pipe", "pipe"] as const)
          : (["ignore", "pipe", "pipe"] as const),
        windowsHide: true,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      },
    );

    if (!child.stdout || !child.stderr) {
      reject(new Error(`启动 ${adapter.displayName} 失败：标准输出管道不可用`));
      return;
    }

    const lines = createInterface({ input: child.stdout });
    let observedSessionId: string | undefined = sessionId;
    let observedAnswer: string | undefined;
    let observedStats: CliRunResult["stats"];
    let observedComplete = false;
    let resultError: Error | undefined;
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      lines.close();
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = () => {
      if (settled) return;
      if (observedAnswer === undefined) {
        fail(new Error(`${adapter.displayName} 未返回有效结果`));
        return;
      }
      settled = true;
      cleanup();
      resolve({
        answer: observedAnswer,
        ...(observedSessionId ? { sessionId: observedSessionId } : {}),
        ...(observedStats ? { stats: observedStats } : {}),
      });
    };

    const onAbort = () => {
      void stopProcessTree(child).finally(() =>
        fail(new Error(`${adapter.displayName} 执行已取消`)),
      );
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void stopProcessTree(child).finally(() =>
        fail(new Error(`${adapter.displayName} 执行超时（>${timeoutMs}ms）`)),
      );
    }, timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });

    // stdin 模式下以 UTF-8 写入提示词并关闭输入流，兼容长文档上下文。
    if (useStdin && child.stdin) {
      child.stdin.on("error", () => {
        // 子进程提前退出时 EPIPE 由 close/error 统一上报。
      });
      child.stdin.end(prompt, "utf8");
    }

    lines.on("line", (line) => {
      if (settled) return;
      const events = adapter.parseEvents(line);
      for (const event of events) {
        onEvent?.(event);
        if (event.type === "retry" || event.type === "turn_start") {
          observedAnswer = undefined;
          observedComplete = false;
          observedStats = undefined;
          if (event.type === "retry" && resultError?.name !== "AbortError")
            resultError = undefined;
        } else if (event.type === "session") {
          observedSessionId = event.sessionId;
        } else if (event.type === "result") {
          if (event.sessionId) observedSessionId = event.sessionId;
          if (event.stats) observedStats = { ...observedStats, ...event.stats };
          if (event.answer) observedAnswer = event.answer;
          observedComplete = event.complete;
        } else if (event.type === "error") {
          if (event.sessionId) observedSessionId = event.sessionId;
          resultError = new Error(event.message);
          if (event.cancelled) resultError.name = "AbortError";
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString("utf8");
    });

    child.once("error", (error) => {
      fail(
        new Error(
          `启动 ${adapter.displayName} (${executable.command}) 失败: ${error.message}`,
          { cause: error },
        ),
      );
    });

    child.once("close", (code) => {
      if (settled || timedOut) return;
      if (signal?.aborted) {
        fail(new Error(`${adapter.displayName} 执行已取消`));
        return;
      }
      if (resultError) {
        fail(resultError);
        return;
      }
      if (sessionId && adapter.isSessionUnavailable?.(stderr)) {
        fail(new Error(stderr.trim() || "CLI 会话已失效"));
        return;
      }
      if (
        code === 0 &&
        observedComplete &&
        typeof observedAnswer === "string" &&
        observedAnswer.trim()
      ) {
        succeed();
        return;
      }
      const error = new Error(
        stderr.trim() ||
          `${adapter.displayName} ${code === 0 ? "未收到完整终态及回答" : `异常退出（exitCode=${code}）`}`,
      );
      if (code === 0) error.name = "IncompleteError";
      fail(error);
    });
  });
}

export async function runCli(options: RunCliOptions): Promise<CliRunResult> {
  const deadline = Date.now() + (options.timeoutMs ?? 300_000);
  const maxRetries =
    options.safeToRetry && options.adapter.retryOnDisconnect
      ? TRANSIENT_RETRY_DELAYS_MS.length
      : 0;

  let attempt = 0;
  while (true) {
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("CLI 总时限已到");
      return await runSingleAttempt({ ...options, timeoutMs: remaining });
    } catch (error) {
      const message = (error as Error).message;
      if (
        (error as Error).name === "AbortError" ||
        attempt >= maxRetries ||
        options.signal?.aborted ||
        !isTransientDisconnect(message)
      ) {
        throw error;
      }
      const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt]!;
      if (Date.now() + delayMs >= deadline) throw error;
      attempt += 1;
      console.warn(
        `[CLI] ${options.adapter.displayName} 瞬时断流，${delayMs}ms 后第 ${attempt} 次重试: ${message}`,
      );
      await sleep(delayMs, options.signal);
    }
  }
}
