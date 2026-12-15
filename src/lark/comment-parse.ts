/**
 * 飞书评论相关的纯解析/格式化函数（无 SDK 依赖，便于单测）：
 * 元素文本提取、评论上下文解析、评论分段与 URL 构造。
 */
import type {
  CommentContext,
  CommentReplyItem,
  LarkFileType,
} from "./types.js";

export const LARK_COMMENT_LIMIT = 1_000;
/** 分段回复时预留给 `[1/N]\n` 序号前缀的安全余量。 */
const COMMENT_CHUNK_SAFE_LIMIT = 950;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 评论单条硬截断兜底（单测及极短限制时使用）。 */
export function fitLarkCommentText(
  text: string,
  limit = LARK_COMMENT_LIMIT,
): string {
  if (limit <= 0) return "";
  const normalized = text.trim();
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * 将超长回复按段落/换行/句末标点切分为多条不超过 Lark 单条上限的评论，
 * 避免长回答被静默截断丢内容；超过 1 条时自动附带 `[i/n]` 序号。
 * 序号前缀长度计入 maxLength，保证每段最终长度不超过 maxLength。
 */
export function splitLarkCommentChunks(
  text: string,
  maxLength = COMMENT_CHUNK_SAFE_LIMIT,
): string[] {
  const normalized = text.trim();
  if (!normalized) return [""];
  if (
    normalized.length <= LARK_COMMENT_LIMIT &&
    normalized.length <= maxLength
  ) {
    return [normalized];
  }

  const effectiveLimit = Math.max(
    20,
    Math.min(maxLength, LARK_COMMENT_LIMIT - 20),
  );
  const rawChunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > effectiveLimit) {
    const window = remaining.slice(0, effectiveLimit);
    const minBreak = Math.floor(effectiveLimit * 0.4);

    let splitAt = window.lastIndexOf("\n\n");
    if (splitAt < minBreak) splitAt = window.lastIndexOf("\n");
    if (splitAt < minBreak) {
      const sentenceMatch = /[。！？.!?；;](?=[^。！？.!?；;]*$)/.exec(window);
      if (sentenceMatch && sentenceMatch.index >= minBreak) {
        splitAt = sentenceMatch.index + 1;
      }
    }
    if (splitAt < minBreak) splitAt = effectiveLimit;

    const head = remaining.slice(0, splitAt).trim();
    if (head) rawChunks.push(head);
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.trim()) {
    rawChunks.push(remaining.trim());
  }

  if (rawChunks.length <= 1) {
    return rawChunks.length === 1 ? rawChunks : [normalized];
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => `[${idx + 1}/${total}]\n${chunk}`);
}

/** 构造 Lark/飞书文档标准链接（用于注入提示词及 lark-cli 操作）。 */
export function buildLarkDocUrl(
  fileToken: string,
  fileType: LarkFileType,
): string {
  const pathSegment = fileType === "doc" ? "docs" : fileType;
  return `https://feishu.cn/${pathSegment}/${fileToken}`;
}

/** 从飞书评论回复的 elements 数组中提取可读纯文本。 */
export function extractReplyElementsText(elements: unknown): string {
  if (!Array.isArray(elements)) return "";
  const parts: string[] = [];
  for (const item of elements) {
    if (!isRecord(item)) continue;
    if (item.type === "text_run" && isRecord(item.text_run)) {
      if (typeof item.text_run.text === "string") {
        parts.push(item.text_run.text);
      }
    } else if (item.type === "person" && isRecord(item.person)) {
      const uid =
        typeof item.person.user_id === "string" ? item.person.user_id : "";
      parts.push(uid ? `@${uid}` : "@成员");
    } else if (item.type === "docs_link" && isRecord(item.docs_link)) {
      if (typeof item.docs_link.url === "string") {
        parts.push(item.docs_link.url);
      }
    }
  }
  return parts.join("").trim();
}

export function parseRawReplies(rawReplies: unknown): CommentReplyItem[] {
  if (!Array.isArray(rawReplies)) return [];
  const replies: CommentReplyItem[] = [];
  for (const item of rawReplies) {
    if (!isRecord(item)) continue;
    const replyId = typeof item.reply_id === "string" ? item.reply_id : "";
    const content = isRecord(item.content) ? item.content : {};
    const text = extractReplyElementsText(content.elements);
    const userId = typeof item.user_id === "string" ? item.user_id : undefined;
    const createTime =
      typeof item.create_time === "number" ? item.create_time : undefined;

    const extra = isRecord(item.extra) ? item.extra : undefined;
    const rawImages =
      extra && Array.isArray(extra.image_list) ? extra.image_list : [];
    const imageList = rawImages
      .filter(
        (img): img is string =>
          typeof img === "string" && img.trim().length > 0,
      )
      .map((img) => img.trim());

    replies.push({
      replyId,
      ...(userId ? { userId } : {}),
      text,
      ...(createTime !== undefined ? { createTime } : {}),
      ...(imageList.length > 0 ? { imageList } : {}),
    });
  }
  return replies;
}

/** 从 Lark 评论对象（及可选的全量回复列表）中提取锚点 ID、划词原文、配图与完整回复链。 */
export function parseLarkCommentContext(
  commentId: string,
  targetReplyId: string,
  data: unknown,
  fullRepliesOverride?: CommentReplyItem[],
): CommentContext {
  const root = isRecord(data) ? data : {};
  const isWhole = root.is_whole === true;
  const quote =
    typeof root.quote === "string" && root.quote.trim()
      ? root.quote.trim()
      : undefined;

  const extra = isRecord(root.extra) ? root.extra : undefined;
  const contentAnchorId =
    extra &&
    typeof extra.content_anchor_id === "string" &&
    extra.content_anchor_id.trim()
      ? extra.content_anchor_id.trim()
      : undefined;

  const replyList = isRecord(root.reply_list) ? root.reply_list : {};
  const replies =
    fullRepliesOverride && fullRepliesOverride.length > 0
      ? fullRepliesOverride
      : parseRawReplies(replyList.replies);

  const matchedReply = targetReplyId
    ? replies.find((r) => r.replyId === targetReplyId)
    : replies[0];
  const latestText = matchedReply?.text.trim() ?? "";

  return {
    commentId,
    isWhole,
    ...(contentAnchorId ? { contentAnchorId } : {}),
    ...(quote ? { quote } : {}),
    replies,
    latestText,
    target: matchedReply,
    status: !matchedReply
      ? "missing"
      : latestText && !/^(?:@(?:ou_[\w-]+|成员)\s*)+$/.test(latestText)
        ? "matched"
        : "empty",
  };
}
