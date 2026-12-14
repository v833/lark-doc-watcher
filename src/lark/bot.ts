/**
 * 飞书云文档 Bot 适配器（参照 agent-os src/im/lark.ts）：
 * - 入站：WSClient 主动建立飞书长连接，实时接收 `drive.notice.comment_add_v1` 评论事件（无需公网回调）。
 * - 出站：Client 调用飞书 Drive / Docx API 读取完整评论楼层与文档正文、挂摘 Typing 表情，并支持超长回复自动分段发送。
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import type {
  BotConnectionState,
  BotIdentity,
  CommentContext,
  CommentReplyItem,
  IncomingDocComment,
  LarkDocBot,
  LarkFileType,
} from "./types.js";

export const LARK_COMMENT_LIMIT = 1_000;
/** 分段回复时预留给 `[1/N]\n` 序号前缀的安全余量。 */
const COMMENT_CHUNK_SAFE_LIMIT = 950;
const MULTI_CHUNK_DELAY_MS = 150;

const VALID_FILE_TYPES = new Set<LarkFileType>([
  "doc",
  "docx",
  "sheet",
  "bitable",
  "slides",
  "file",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
 */
export function splitLarkCommentChunks(
  text: string,
  maxLength = COMMENT_CHUNK_SAFE_LIMIT,
): string[] {
  const normalized = text.trim();
  if (!normalized) return [""];
  if (normalized.length <= LARK_COMMENT_LIMIT && normalized.length <= maxLength) {
    return [normalized];
  }

  const effectiveLimit = Math.max(20, Math.min(maxLength, LARK_COMMENT_LIMIT - 20));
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

function parseRawReplies(rawReplies: unknown): CommentReplyItem[] {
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
    const rawImages = extra && Array.isArray(extra.image_list) ? extra.image_list : [];
    const imageList = rawImages
      .filter((img): img is string => typeof img === "string" && img.trim().length > 0)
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
    : undefined;
  const latestText =
    matchedReply?.text ||
    replies[replies.length - 1]?.text ||
    "";

  return {
    commentId,
    isWhole,
    ...(contentAnchorId ? { contentAnchorId } : {}),
    ...(quote ? { quote } : {}),
    replies,
    latestText,
  };
}

function normalizeFileType(value: unknown): LarkFileType | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase() as LarkFileType;
  return VALID_FILE_TYPES.has(lower) ? lower : undefined;
}

export interface StartLarkDocBotOptions {
  appId: string;
  appSecret: string;
  onComment: (comment: IncomingDocComment, bot: LarkDocBot) => Promise<void>;
  onConnectionState?: (state: BotConnectionState) => void;
}

export function startLarkDocBot(
  options: StartLarkDocBotOptions,
): LarkDocBot {
  const { appId, appSecret, onComment, onConnectionState } = options;
  let connectionState: BotConnectionState = "connecting";
  const setConnectionState = (state: BotConnectionState) => {
    connectionState = state;
    onConnectionState?.(state);
  };

  const client = new Lark.Client({ appId, appSecret });

  /**
   * 拉取目标评论原始数据：
   * 实测飞书新版划词局部评论调用 fileComment.get 会返回 404 (code=1069307 not exist)，
   * 因此优先通过 fileComment.list 按 comment_id 精确查找，找不到时再回退 fileComment.get。
   */
  async function fetchCommentRaw(comment: IncomingDocComment): Promise<unknown> {
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const listResp = await client.drive.fileComment.list({
        path: { file_token: comment.fileToken },
        params: {
          file_type: comment.fileType,
          page_size: 100,
          user_id_type: "open_id",
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      if (listResp.code && listResp.code !== 0) break;
      const items = listResp.data?.items ?? [];
      const found = items.find((item) => item.comment_id === comment.commentId);
      if (found) return found;
      if (!listResp.data?.has_more || !listResp.data?.page_token) break;
      pageToken = listResp.data.page_token;
    }

    const response = await client.drive.fileComment.get({
      path: {
        file_token: comment.fileToken,
        comment_id: comment.commentId,
      },
      params: {
        file_type: comment.fileType,
        user_id_type: "open_id",
      },
    });
    if (response.code && response.code !== 0) {
      throw new Error(
        `读取飞书评论失败 (code=${response.code}): ${response.msg ?? "未知错误"}`,
      );
    }
    return response.data;
  }

  /** 分页拉取单条评论下的完整回复列表，解决 fileComment.list 内联回复截断问题。 */
  async function fetchAllCommentReplies(
    comment: IncomingDocComment,
  ): Promise<CommentReplyItem[] | undefined> {
    const allReplies: CommentReplyItem[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const resp = await client.drive.fileCommentReply.list({
        path: {
          file_token: comment.fileToken,
          comment_id: comment.commentId,
        },
        params: {
          file_type: comment.fileType,
          page_size: 100,
          user_id_type: "open_id",
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      if (resp.code && resp.code !== 0) return undefined;
      allReplies.push(...parseRawReplies(resp.data?.items));
      if (!resp.data?.has_more || !resp.data?.page_token) break;
      pageToken = resp.data.page_token;
    }

    return allReplies.length > 0 ? allReplies : undefined;
  }

  async function findRootReplyId(comment: IncomingDocComment): Promise<string> {
    const raw = await fetchCommentRaw(comment);
    const parsed = parseLarkCommentContext(
      comment.commentId,
      comment.replyId,
      raw,
    );
    return parsed.replies[0]?.replyId ?? "";
  }

  let closed = false;
  let wsClient: Lark.WSClient | undefined;

  const bot: LarkDocBot = {
    appId,
    getConnectionState: () => connectionState,

    async getIdentity(): Promise<BotIdentity> {
      const response = (await client.request({
        url: "/open-apis/bot/v3/info",
        method: "GET",
      })) as { bot?: { open_id?: string; app_name?: string } };
      if (!response.bot?.open_id) {
        throw new Error(`飞书未返回 bot open_id (appId=${appId})`);
      }
      return {
        openId: response.bot.open_id,
        name: response.bot.app_name?.trim() || appId,
      };
    },

    async getCommentContext(comment): Promise<CommentContext> {
      const raw = await fetchCommentRaw(comment);
      const initial = parseLarkCommentContext(
        comment.commentId,
        comment.replyId,
        raw,
      );

      // 若触发回复未在内联列表中，或楼层较长（>=5条可能被内联截断），主动分页拉取全量回复。
      const missingTarget =
        Boolean(comment.replyId) &&
        !initial.replies.some((r) => r.replyId === comment.replyId);
      if (missingTarget || initial.replies.length >= 5) {
        try {
          const fullReplies = await fetchAllCommentReplies(comment);
          if (fullReplies && fullReplies.length >= initial.replies.length) {
            return parseLarkCommentContext(
              comment.commentId,
              comment.replyId,
              raw,
              fullReplies,
            );
          }
        } catch (error) {
          console.warn(
            `[评论] 分页拉取完整回复失败，降级使用内联回复列表: ${(error as Error).message}`,
          );
        }
      }

      return initial;
    },

    async getDocumentSnapshot(fileToken, fileType) {
      const url = buildLarkDocUrl(fileToken, fileType);
      if (fileType !== "docx") {
        return { fileToken, fileType, url };
      }

      let title: string | undefined;
      let rawContent: string | undefined;

      try {
        const meta = await client.docx.v1.document.get({
          path: { document_id: fileToken },
        });
        if (!meta.code || meta.code === 0) {
          title = meta.data?.document?.title?.trim() || undefined;
        }
      } catch (error) {
        console.warn(
          `[飞书] 读取文档标题失败 (${fileToken}):`,
          (error as Error).message,
        );
      }

      try {
        const raw = await client.docx.v1.document.rawContent({
          path: { document_id: fileToken },
        });
        if (!raw.code || raw.code === 0) {
          rawContent = raw.data?.content?.trim() || undefined;
        }
      } catch (error) {
        console.warn(
          `[飞书] 读取文档正文失败 (${fileToken}):`,
          (error as Error).message,
        );
      }

      return {
        fileToken,
        fileType,
        url,
        ...(title ? { title } : {}),
        ...(rawContent ? { rawContent } : {}),
      };
    },

    async replyToComment(comment, text) {
      const chunks = splitLarkCommentChunks(text);
      for (let i = 0; i < chunks.length; i += 1) {
        if (i > 0) await sleep(MULTI_CHUNK_DELAY_MS);
        const response = await client.drive.fileCommentReply.create({
          path: {
            file_token: comment.fileToken,
            comment_id: comment.commentId,
          },
          params: {
            file_type: comment.fileType,
            user_id_type: "open_id",
          },
          data: {
            content: {
              elements: [
                {
                  type: "text_run",
                  text_run: { text: fitLarkCommentText(chunks[i]!) },
                },
              ],
            },
          },
        });
        if (response.code && response.code !== 0) {
          throw new Error(
            `回复飞书文档评论失败 (第 ${i + 1}/${chunks.length} 段, code=${response.code}): ${response.msg ?? "未知错误"}`,
          );
        }
      }
    },

    async setCommentWorking(comment, active) {
      const replyId = comment.replyId || (await findRootReplyId(comment));
      if (!replyId) throw new Error("评论没有可用的根回复 ID");
      const response = await client.drive.v2.commentReaction.updateReaction({
        path: { file_token: comment.fileToken },
        params: { file_type: comment.fileType },
        data: {
          action: active ? "add" : "delete",
          reply_id: replyId,
          reaction_type: "Typing",
        },
      });
      if (response.code && response.code !== 0) {
        throw new Error(
          `更新飞书评论 Typing 表情失败 (code=${response.code}): ${response.msg ?? "未知错误"}`,
        );
      }
    },

    close() {
      if (closed) return;
      closed = true;
      try {
        (wsClient as unknown as { close?: (opts?: { force?: boolean }) => void })?.close?.({
          force: true,
        });
      } catch {
        // 忽略关闭长连接时的次要异常。
      }
    },
  };

  const dispatcher = new Lark.EventDispatcher({}).register({
    "drive.notice.comment_add_v1": async (data) => {
      const meta = data.notice_meta;
      const fileType = normalizeFileType(meta?.file_type);
      if (!meta?.file_token || !fileType || !data.comment_id) {
        return undefined;
      }
      await onComment(
        {
          eventId: data.event_id ?? "",
          fileToken: meta.file_token,
          fileType,
          commentId: data.comment_id,
          replyId: data.reply_id ?? "",
          senderOpenId: meta.from_user_id?.open_id ?? "",
          senderUnionId: meta.from_user_id?.union_id ?? "",
          mentionedBot: data.is_mentioned ?? false,
        },
        bot,
      );
      return undefined;
    },
  });

  wsClient = new Lark.WSClient({
    appId,
    appSecret,
    onReady: () => setConnectionState("connected"),
    onReconnecting: () => setConnectionState("reconnecting"),
    onReconnected: () => setConnectionState("connected"),
    onError: () => setConnectionState("failed"),
  });

  void wsClient
    .start({ eventDispatcher: dispatcher })
    .catch(() => setConnectionState("failed"));

  return bot;
}
