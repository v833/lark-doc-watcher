import "dotenv/config";
import { loadLarkWatcherConfig } from "../config.js";
import { StateStore } from "../core/state-store.js";

const [action, id, confirm] = process.argv.slice(2);
const db = new StateStore(loadLarkWatcherConfig().statePath);
try {
  if (action === "status" || action === "migrate")
    console.log(JSON.stringify(db.pending(), null, 2));
  else {
    const task = id && db.byId(id);
    if (!task) throw Error("请指定有效的任务 ID");
    if (action === "show")
      console.log(
        JSON.stringify({ task, remaining: db.remaining(task.id) }, null, 2),
      );
    else if (confirm !== "--confirmed")
      throw Error("请停服并核对飞书远端结果后追加 --confirmed");
    else if (
      task.phase === "MANUAL_REVIEW" &&
      task.error === "reply_retry_limit" &&
      action === "retry"
    ) {
      task.retries = 0;
      db.save(task, "REPLY_FAILED");
    } else if (
      task.phase === "MANUAL_REVIEW" &&
      task.pendingChunk !== undefined &&
      action === "sent"
    )
      db.confirm(task, task.pendingChunk, "manually_confirmed");
    else if (
      task.phase === "MANUAL_REVIEW" &&
      task.pendingChunk !== undefined &&
      action === "unsent"
    ) {
      delete task.pendingChunk;
      task.retries = 0;
      db.save(task, "REPLY_FAILED");
    } else if (
      task.phase === "MANUAL_REVIEW" &&
      task.error === "write_unverified" &&
      task.plan &&
      action === "verify"
    )
      db.change(task, "VERIFY_REQUIRED");
    else if (
      task.phase === "MANUAL_REVIEW" &&
      task.pendingChunk === undefined &&
      !db.remaining(task.id).length &&
      action === "unwritten"
    ) {
      if (task.plan)
        throw Error(
          "已有修改计划，请使用 verify 回读或 close 关闭，避免重放 AI",
        );
      delete task.answer;
      task.retries = 0;
      db.save(task, "RETRYABLE");
    } else if (task.phase === "MANUAL_REVIEW" && action === "close")
      db.finish(task);
    else throw Error("该阶段不支持此操作");
  }
} finally {
  db.close();
}
