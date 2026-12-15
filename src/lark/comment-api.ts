/**
 * 飞书评论 REST 访问层：评论详情、完整回复分页、Typing 表情、评论回复与文档快照读取。
 * 从 bot.ts 拆出，仅负责与 @larksuiteoapi/node-sdk 交互。
 */
import type * as Lark from "@larksuiteoapi/node-sdk";
import {
  buildLarkDocUrl,
  parseLarkCommentContext,
  parseRawReplies,
} from "./comment-parse.js";
import type {
  CommentContext,
  CommentReplyItem,
  DocumentSnapshot,
  IncomingDocComment,
  LarkFileType,
} from "./types.js";

const MAX_COMMENT_LIST_PAGES = 5;
const MAX_REPLY_LIST_PAGES = 10;
const INLINE_REPLIES_TRUNCATION_THRESHOLD = 5;
const MULTI_CHUNK_DELAY_MS = 150;

export interface LarkCommentApi {
  getCommentContext(comment: IncomingDocComment): Promise<CommentContext>;
  getDocumentSnapshot(
    fileToken: string,
    fileType: LarkFileType,
  ): Promise<DocumentSnapshot>;
  replyToComment(comment: IncomingDocComment, text: string): Promise<void>;
  setCommentWorking(comment: IncomingDocComment, active: boolean): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createLarkCommentApi(
  client: Lark.Client,
  deps: {
    fitText: (text: string) => string;
    splitChunks: (text: string) => string[];
  },
): LarkCommentApi {
  /**
   * 拉取目标评论原始数据：
   * 实测飞书新版划词局部评论调用 fileComment.get 会返回 404 (code=1069307 not exist)，
   * 因此优先通过 fileComment.list 按 comment_id 精确查找，找不到时再回退 fileComment.get。
   */
  async function fetchCommentRaw(comment: IncomingDocComment): Promise<unknown> {
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_COMMENT_LIST_PAGES; page += 1) {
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

    for (let page = 0; page < MAX_REPLY_LIST_PAGES; page += 1) {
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

  return {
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
      if (
        missingTarget ||
        initial.replies.length >= INLINE_REPLIES_TRUNCATION_THRESHOLD
      ) {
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
      const chunks = deps.splitChunks(text);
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
                  text_run: { text: deps.fitText(chunks[i]!) },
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
  };
}
