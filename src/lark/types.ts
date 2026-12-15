/**
 * 飞书云文档评论监听与读写抽象模型（参照 agent-os src/im/lark.ts）：
 * 隔离 @larksuiteoapi/node-sdk 原始数据结构，向外暴露稳定的领域类型。
 */

export type LarkFileType =
  | "doc"
  | "docx"
  | "sheet"
  | "bitable"
  | "slides"
  | "file";

export type BotConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed";

export interface BotIdentity {
  openId: string;
  name: string;
}

/** 飞书 `drive.notice.comment_add_v1` 长连接归一化事件。 */
export interface IncomingDocComment {
  eventId: string;
  fileToken: string;
  fileType: LarkFileType;
  commentId: string;
  replyId: string;
  senderOpenId: string;
  senderUnionId: string;
  mentionedBot: boolean;
}

export interface CommentReplyItem {
  replyId: string;
  userId?: string;
  text: string;
  createTime?: number;
  /** 该条回复附带的图片 token/URL 列表（来自 reply.extra.image_list）。 */
  imageList?: string[];
}

/** 从飞书评论详情接口读取到的完整评论上下文。 */
export interface CommentContext {
  commentId: string;
  isWhole: boolean;
  /** 飞书评论挂载的正文锚点块 ID（来自 comment.extra.content_anchor_id）。 */
  contentAnchorId?: string;
  /** 用户划词评论选中的正文原文片段（全文评论时为空）。 */
  quote?: string;
  /** 评论线程中的全部回复（按时间顺序）。 */
  replies: CommentReplyItem[];
  status?: "matched" | "missing" | "empty" | "incomplete";
  target?: CommentReplyItem;
  /** 仅本次触发回复的正文。 */
  latestText: string;
}

export interface DocumentSnapshot {
  fileToken: string;
  fileType: LarkFileType;
  title?: string;
  url: string;
  rawContent?: string;
  readStatus?: "empty" | "unavailable";
  anchorText?: string;
  revision?: number;
  blocks?: { id: string; text: string }[];
}

export interface ChangePlan {
  revision: number;
  edits: { blockId: string; before: string; after: string }[];
}

export class ReplyRejected extends Error {}

export interface LarkDocBot {
  readonly appId: string;
  connect?(): void;
  getConnectionState(): BotConnectionState;
  getIdentity(): Promise<BotIdentity>;
  /** 拉取评论详情（划词原文 + 回复链）。 */
  getCommentContext(comment: IncomingDocComment): Promise<CommentContext>;
  /** 拉取文档标题与纯文本正文（用于给 AI 提供上下文；非 docx 或失败时降级返回基本信息）。 */
  getDocumentSnapshot(
    fileToken: string,
    fileType: LarkFileType,
    includeEditableBlocks?: boolean,
    selection?: Pick<CommentContext, "quote" | "contentAnchorId">,
  ): Promise<DocumentSnapshot>;
  applyChanges?(
    fileToken: string,
    plan: ChangePlan,
    requestId: string,
  ): Promise<number | undefined>;
  sendChunk?(
    comment: IncomingDocComment,
    text: string,
  ): Promise<string | undefined>;
  /** 在原评论下回复文本；超过飞书单条评论上限时自动按段落分条发送。 */
  replyToComment(comment: IncomingDocComment, text: string): Promise<void>;
  /** 给评论根回复添加/移除飞书原生 Typing 表情。 */
  setCommentWorking(
    comment: IncomingDocComment,
    active: boolean,
  ): Promise<void>;
  /** 优雅关闭长连接。 */
  close(): void;
}
