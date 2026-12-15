import { setTimeout as sleep } from "node:timers/promises";
import type { IncomingDocComment, LarkDocBot } from "../lark/types.js";

export async function readTrigger(
  bot: LarkDocBot,
  comment: IncomingDocComment,
  signal: AbortSignal,
  self?: string,
) {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(200 * i, undefined, { signal });
    signal.throwIfAborted();
    const context = await bot.getCommentContext(comment).catch(() => undefined);
    if (
      !context ||
      context.status === "incomplete" ||
      context.status === "missing"
    )
      continue;
    const index = comment.replyId
      ? context.replies.findIndex((r) => r.replyId === comment.replyId)
      : 0;
    const target = context.replies[index];
    if (
      !target ||
      (target.userId &&
        comment.senderOpenId &&
        target.userId !== comment.senderOpenId)
    )
      continue;
    const text = target.text.trim();
    const question = (self ? text.replace(`@${self}`, "") : text)
      .replace(/@ou_[\w-]+/g, "")
      .trim();
    if (
      !question ||
      context.status === "empty" ||
      /^[?？。！!…\s]+$/.test(question)
    ) {
      if (target.imageList?.length)
        return "我看不到评论图片里的内容。能把关键文字或想问的问题发在本楼吗？";
      return context.quote
        ? "想让我解释这段话，还是帮你润色？"
        : "你想了解哪部分内容？请划选原文或补充一句具体问题。";
    }
    if (
      !context.quote &&
      !context.contentAnchorId &&
      index === 0 &&
      /^(这[个里段句]?|那[个里段句]?)(呢|是什么意思|怎么理解|有问题吗)?[?？。]*$/.test(
        question,
      )
    )
      return "你指的是哪段话？请划选原文或把这句话贴到评论里。";
    // 事件延迟送达时，后续楼层不能改变本次问题的含义。
    return {
      ...context,
      replies: context.replies.slice(0, index + 1),
      target,
      latestText: text,
    };
  }
  return "暂时没读到本次评论。请在本楼重新 @ 我并附上问题。";
}
