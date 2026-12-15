import type * as Lark from "@larksuiteoapi/node-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import {
  parseLarkCommentContext,
  parseRawReplies,
  buildLarkDocUrl,
} from "./comment-parse.js";
import {
  ReplyRejected,
  type IncomingDocComment,
  type CommentReplyItem,
  type LarkDocBot,
} from "./types.js";
import { docxApi } from "./docx.js";

export type LarkCommentApi = Required<
  Pick<
    LarkDocBot,
    | "getCommentContext"
    | "getDocumentSnapshot"
    | "replyToComment"
    | "setCommentWorking"
    | "sendChunk"
    | "applyChanges"
  >
>;

export function createLarkCommentApi(
  client: Lark.Client,
  deps: {
    fitText: (text: string) => string;
    splitChunks: (text: string) => string[];
  },
): LarkCommentApi {
  const pathOf = (c: IncomingDocComment) => ({
    file_token: c.fileToken,
    comment_id: c.commentId,
  });
  const paramsOf = (c: IncomingDocComment) => ({
    file_type: c.fileType,
    user_id_type: "open_id" as const,
  });
  // 划词评论直接 get 可能返回 1069307，先按 ID 查列表。
  async function fetchCommentRaw(c: IncomingDocComment) {
    let page_token: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res = await client.drive.fileComment.list({
        path: { file_token: c.fileToken },
        params: { ...paramsOf(c), page_size: 100, page_token },
      });
      if (res.code) break;
      const found = res.data?.items?.find(
        (item) => item.comment_id === c.commentId,
      );
      if (found) return found;
      if (!res.data?.has_more || !res.data.page_token) break;
      page_token = res.data.page_token;
    }
    const res = await client.drive.fileComment.get({
      path: pathOf(c),
      params: paramsOf(c),
    });
    if (res.code || !res.data) throw Error(`评论读取失败 ${res.code}`);
    return res.data;
  }

  async function context(c: IncomingDocComment) {
    const raw = await fetchCommentRaw(c);
    const parse = (items?: CommentReplyItem[]) =>
      parseLarkCommentContext(c.commentId, c.replyId, raw, items);
    const initial = parse();
    if (initial.target && initial.replies.length < 5) return initial;
    const replies: CommentReplyItem[] = [];
    let page_token: string | undefined;
    let complete = false;
    try {
      for (let page = 0; page < 10; page++) {
        const res = await client.drive.fileCommentReply.list({
          path: pathOf(c),
          params: { ...paramsOf(c), page_size: 100, page_token },
        });
        if (res.code || !res.data) break;
        replies.push(...parseRawReplies(res.data.items));
        if (!res.data.has_more) {
          complete = true;
          break;
        }
        if (!res.data.page_token) break;
        page_token = res.data.page_token;
      }
    } catch {
      /* 已命中的目标仍可使用 */
    }
    const full = parse(replies);
    if (
      full.target &&
      (!initial.target ||
        (full.target.replyId === initial.target.replyId && complete))
    )
      return full;
    if (!initial.target && !complete) initial.status = "incomplete";
    return initial;
  }

  async function sendChunk(c: IncomingDocComment, text: string) {
    const res = await client.drive.fileCommentReply.create({
      path: pathOf(c),
      params: paramsOf(c),
      data: {
        content: {
          elements: [
            { type: "text_run", text_run: { text: deps.fitText(text) } },
          ],
        },
      },
    });
    if (res.code) throw new ReplyRejected(`评论被拒绝 code=${res.code}`);
    if (res.code !== 0 && !res.data?.reply_id) throw Error("评论回执缺失");
    return res.data?.reply_id;
  }
  const docx = docxApi(client);
  return {
    async getCommentContext(c) {
      try {
        return await context(c);
      } catch {
        return {
          commentId: c.commentId,
          isWhole: false,
          replies: [],
          latestText: "",
          status: "incomplete",
        };
      }
    },
    async getDocumentSnapshot(
      fileToken,
      fileType,
      includeEditableBlocks,
      selection,
    ) {
      const url = buildLarkDocUrl(fileToken, fileType);
      return {
        fileToken,
        fileType,
        url,
        ...(fileType === "docx"
          ? await docx.snapshot(fileToken, includeEditableBlocks, selection)
          : {}),
      };
    },
    applyChanges: docx.applyChanges,
    sendChunk,
    async replyToComment(c, text) {
      for (const [i, part] of deps.splitChunks(text).entries()) {
        if (i) await sleep(150);
        await sendChunk(c, part);
      }
    },
    async setCommentWorking(c, active) {
      const reply_id = c.replyId || (await context(c)).target?.replyId;
      if (!reply_id) throw Error("评论没有根回复 ID");
      const res = await client.drive.v2.commentReaction.updateReaction({
        path: { file_token: c.fileToken },
        params: { file_type: c.fileType },
        data: {
          action: active ? "add" : "delete",
          reply_id,
          reaction_type: "Typing",
        },
      });
      if (res.code) throw Error(`Typing 失败 code=${res.code}`);
    },
  };
}
