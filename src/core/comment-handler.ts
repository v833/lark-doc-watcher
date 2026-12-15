import type { LarkBotConfig } from "../config.js";
import type { IncomingDocComment, LarkDocBot } from "../lark/types.js";
import { TaskScheduler } from "./scheduler.js";
import { TaskExecutor, type CommentHandlerOptions } from "./task-executor.js";
export type {
  CommentExecutionRequest,
  CommentExecutor,
  CommentHandlerOptions,
} from "./task-executor.js";

export function buildCommentEventKey(comment: IncomingDocComment) {
  return (
    comment.eventId.trim() ||
    [comment.fileToken, comment.commentId, comment.replyId].join(":")
  );
}
export class LarkCommentHandler {
  private scheduler: TaskScheduler;
  private executor: TaskExecutor;
  private inFlight = new Set<string>();
  constructor(private opts: CommentHandlerOptions) {
    this.scheduler = new TaskScheduler(opts.config.scheduler);
    this.executor = new TaskExecutor(opts);
  }
  status() {
    return this.scheduler.status();
  }
  async stop(graceMs = 5000) {
    await this.scheduler.stop(graceMs);
  }
  async recover(role: LarkBotConfig, bot: LarkDocBot, self?: string) {
    const pending = this.opts.stateStore.recoverable(role.id);
    const batch = this.opts.config.scheduler?.maxQueueSize ?? 200;
    for (let i = 0; i < pending.length; i += batch) {
      if (this.scheduler.controller.signal.aborted) return;
      await Promise.all(
        pending
          .slice(i, i + batch)
          .map((task) => this.schedule(role, bot, task.comment, self)),
      );
    }
  }
  schedule(
    role: LarkBotConfig,
    bot: LarkDocBot,
    comment: IncomingDocComment,
    self?: string,
  ): Promise<void> | undefined {
    const { config, stateStore: store } = this.opts;
    const signal = this.scheduler.controller.signal;
    if (
      signal.aborted ||
      !comment.mentionedBot ||
      (self && comment.senderOpenId === self) ||
      !config.fileTypes.includes(comment.fileType) ||
      (config.allowedFileTokens.length &&
        !config.allowedFileTokens.includes(comment.fileToken))
    )
      return;
    const key = `${role.id}:${buildCommentEventKey(comment)}`;
    if (this.inFlight.has(key) || store.hasProcessedEvent(key)) return;
    // WS 回调返回前完成持久化，重投仅复用原始事件。
    const task = store.find(key) ?? store.receive(key, role, comment);
    if (
      task.appId !== role.appId ||
      task.phase === "MANUAL_REVIEW" ||
      task.phase === "COMPLETED" ||
      task.comment.fileToken !== comment.fileToken
    )
      return;
    if (task.phase === "RETRYABLE" || task.phase === "REPLY_FAILED") {
      task.retries = (task.retries ?? 0) + 1;
      if (task.retries > 3) {
        store.save(
          task,
          "MANUAL_REVIEW",
          task.phase === "REPLY_FAILED"
            ? "reply_retry_limit"
            : "queue_retry_limit",
        );
        return;
      }
      store.save(task, task.phase);
    }
    if (["RECEIVED", "RETRYABLE", "QUEUED"].includes(task.phase))
      store.save(task, "QUEUED");
    const queued = Date.now();
    this.inFlight.add(key);
    return this.scheduler
      .submit(
        role.id,
        task.comment.fileToken,
        async () => {
          task.queueMs = Date.now() - queued;
          await this.executor.run(task, role, bot, signal, self);
        },
        (reason) => {
          store.save(
            task,
            task.phase === "QUEUED" ? "RETRYABLE" : task.phase,
            reason,
          );
          console.warn(JSON.stringify({ taskId: task.id, reason }));
        },
      )
      .finally(() => this.inFlight.delete(key));
  }
}
