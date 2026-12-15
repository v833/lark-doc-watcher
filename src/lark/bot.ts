/**
 * 飞书云文档 Bot 适配器（参照 agent-os src/im/lark.ts）：
 * - 入站：WSClient 主动建立飞书长连接，实时接收 `drive.notice.comment_add_v1` 评论事件（无需公网回调）。
 * - 出站：委托 comment-api 调用飞书 Drive / Docx API 读取评论与文档、挂摘 Typing 表情、分段回复。
 * - 纯解析/分段函数位于 comment-parse，此处重新导出以保持既有导入路径不变。
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import { createLarkCommentApi } from "./comment-api.js";
import {
  fitLarkCommentText,
  LARK_COMMENT_LIMIT,
  splitLarkCommentChunks,
} from "./comment-parse.js";
import type {
  BotConnectionState,
  BotIdentity,
  IncomingDocComment,
  LarkDocBot,
  LarkFileType,
} from "./types.js";

export {
  buildLarkDocUrl,
  extractReplyElementsText,
  fitLarkCommentText,
  LARK_COMMENT_LIMIT,
  parseLarkCommentContext,
  splitLarkCommentChunks,
} from "./comment-parse.js";

const VALID_FILE_TYPES = new Set<LarkFileType>([
  "doc",
  "docx",
  "sheet",
  "bitable",
  "slides",
  "file",
]);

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
  const api = createLarkCommentApi(client, {
    fitText: fitLarkCommentText,
    splitChunks: splitLarkCommentChunks,
  });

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

    getCommentContext: api.getCommentContext,
    getDocumentSnapshot: api.getDocumentSnapshot,
    replyToComment: api.replyToComment,
    setCommentWorking: api.setCommentWorking,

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
