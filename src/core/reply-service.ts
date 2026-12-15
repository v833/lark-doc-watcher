import { setTimeout as sleep } from "node:timers/promises";
import { splitLarkCommentChunks } from "../lark/comment-parse.js";
import { ReplyRejected, type LarkDocBot } from "../lark/types.js";
import type { Task, TaskRepository } from "./state-store.js";

export class ReplyService {
  constructor(private store: TaskRepository) {}
  prepare(task: Task, text: string) {
    this.store.prepareReply(task, text, splitLarkCommentChunks(text));
  }
  async deliver(task: Task, bot: LarkDocBot, signal: AbortSignal) {
    const start = Date.now();
    for (const [index, chunk] of this.store.remaining(task.id).entries()) {
      if (index) await sleep(150, undefined, { signal });
      signal.throwIfAborted();
      // 发出前先记录序号。崩溃或丢失回执时，原文可能已送达，必须人工核对。
      if (task.pendingChunk !== undefined) {
        this.store.save(task, "MANUAL_REVIEW", "reply_receipt_unknown");
        return;
      }
      task.pendingChunk = chunk.idx;
      this.store.save(task, "REPLYING");
      let receipt: string | undefined;
      try {
        if (bot.sendChunk)
          receipt = await bot.sendChunk(task.comment, chunk.text);
        else await bot.replyToComment(task.comment, chunk.text);
      } catch (e) {
        task.replyMs = Date.now() - start;
        if (e instanceof ReplyRejected) {
          delete task.pendingChunk;
          this.store.save(task, "REPLY_FAILED", "reply_rejected");
        } else this.store.save(task, "MANUAL_REVIEW", "reply_receipt_unknown");
        return;
      }
      this.store.confirm(task, chunk.idx, receipt ?? "accepted");
    }
    task.replyMs = Date.now() - start;
    this.store.finish(task);
  }
}
