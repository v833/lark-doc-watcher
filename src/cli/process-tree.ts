/**
 * 子进程树安全终止（参照 agent-os src/cli/process-tree.ts）：
 * Windows 下使用 taskkill /PID <pid> /T /F 彻底清理 CLI 及其派生进程。
 */
import { spawn, type ChildProcess } from "node:child_process";

const STOP_GRACE_MS = 2_000;

export function stopProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null) return Promise.resolve();

  if (process.platform !== "win32") {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.removeListener("close", finish);
        resolve();
      };
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        finish();
      }, STOP_GRACE_MS);
      timer.unref();
      child.once("close", finish);
      child.kill("SIGTERM");
    });
  }

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener("close", finish);
      resolve();
    };
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill();
      finish();
    }, STOP_GRACE_MS * 2);
    timer.unref();
    child.once("close", finish);

    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", () => {
      if (child.exitCode === null) child.kill();
      finish();
    });
    killer.once("close", () => {
      if (child.exitCode !== null) finish();
    });
  });
}
