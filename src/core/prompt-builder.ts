/**
 * 飞书云文档评论提示词构造器（参照 agent-os product.comment-followup + lark-doc Skill）：
 * 注入角色身份、文档元信息、划词引用原文、完整评论链、文档正文上下文，
 * 以及经验证的 `lark-cli --profile <profile> docs +fetch / +update --as bot` 精确命令速查。
 */
import type { LarkBotConfig } from "../config.js";
import type {
  CommentContext,
  CommentReplyItem,
  DocumentSnapshot,
  IncomingDocComment,
} from "../lark/types.js";

const MAX_DOCUMENT_CONTEXT_CHARS = 14_000;
/** 评论回复历史总量上限，防止长评论楼把 prompt 撑爆。 */
const MAX_COMMENT_HISTORY_CHARS = 8_000;
/** 单条回复正文上限。 */
const MAX_SINGLE_REPLY_CHARS = 2_000;

function trimText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * 按总量上限裁剪评论回复历史：优先保留最近（含本次触发）的回复，
 * 被裁掉的部分在 prompt 中注明可用 lark-cli 查看完整历史。
 */
function trimCommentReplies(
  replies: CommentReplyItem[],
  targetReplyId: string,
): { kept: CommentReplyItem[]; omittedCount: number } {
  const keptIndices: number[] = [];
  let total = 0;
  // 从最新往旧累加，保证最近对话（含本次触发）优先保留。
  for (let i = replies.length - 1; i >= 0; i -= 1) {
    const reply = replies[i]!;
    const cost = reply.text.length + 80; // 预留说话人/ID/图片标注开销
    if (keptIndices.length > 0 && total + cost > MAX_COMMENT_HISTORY_CHARS) {
      break;
    }
    total += cost;
    keptIndices.push(i);
  }
  // 触发回复若因超长被裁掉，强制补回（它是指令本体），并保持原始时间顺序。
  if (targetReplyId && !keptIndices.some((i) => replies[i]!.replyId === targetReplyId)) {
    const targetIndex = replies.findIndex((r) => r.replyId === targetReplyId);
    if (targetIndex >= 0) keptIndices.push(targetIndex);
  }
  keptIndices.sort((a, b) => a - b);
  const kept = keptIndices.map((i) => replies[i]!);
  return { kept, omittedCount: replies.length - kept.length };
}

export interface BuildCommentPromptInput {
  botConfig: LarkBotConfig;
  comment: IncomingDocComment;
  context?: CommentContext;
  document: DocumentSnapshot;
  /** 机器人自身的 open_id，用于在评论对话记录中区分 `[你/机器人]` 与 `[用户]`。 */
  selfOpenId?: string;
}

function trimDocumentText(content: string, fetchHint: string): string {
  const normalized = content.trim();
  if (normalized.length <= MAX_DOCUMENT_CONTEXT_CHARS) return normalized;
  const head = Math.floor(MAX_DOCUMENT_CONTEXT_CHARS * 0.65);
  const tail = MAX_DOCUMENT_CONTEXT_CHARS - head;
  return [
    normalized.slice(0, head),
    `\n\n...（文档较长，中间内容已省略，如需精确定位块请使用 ${fetchHint} 读取）...\n\n`,
    normalized.slice(-tail),
  ].join("");
}

export function buildCommentPrompt(input: BuildCommentPromptInput): string {
  const { botConfig, comment, context, document, selfOpenId } = input;
  const profile = botConfig.larkProfile;
  const isPi = botConfig.engine === "pi";
  const fetchHint = isPi
    ? '`lark_doc`（command="fetch"）'
    : `\`lark-cli --profile ${profile} docs +fetch --as bot --doc "${comment.fileToken}" --detail with-ids\``;
  const sections: string[] = [];

  sections.push(
    [
      "## 你的角色身份",
      `- 名称：${botConfig.name}（id: ${botConfig.id}）`,
      `- 职责：${botConfig.role}`,
      ...(botConfig.systemPrompt ? ["", botConfig.systemPrompt] : []),
    ].join("\n"),
  );

  sections.push(
    [
      "## 飞书云文档评论处理规范",
      "用户在飞书云文档的评论中 @ 了你，需要你响应处理。",
      "1. **若指令要求修改、简化、润色、重写、补充或调整文档正文**：必须直接修改原飞书云文档（不要只给建议不改文档）。" +
        (isPi ? "只使用下方 lark_doc 工具。" : `严格使用下方 lark-cli 精确命令，所有命令必须携带 \`--profile ${profile} --as bot\`。`),
      "2. **若指令仅是提问、分析、评审或征求建议**（不要求改正文）：不要改动文档正文，直接输出清晰简洁的答案即可。",
      "3. **保护文档已有资源与评论**：优先使用局部替换（`str_replace` / `block_replace` / `block_insert_after` / `block_delete`），禁止使用 `overwrite` 清空重写全文以免丢失图片和评论。",
      "4. **最终回答规范**：监听器会自动把你的最终回答回复到该飞书评论下（超过 1000 字会自动按段落分条发送，但仍请尽量精炼清晰）。直接输出给评论者看的结论或具体改动说明，不要客套，**禁止**自行调用飞书评论回复或解决接口（评论是否解决由用户复查后决定）。",
    ].join("\n"),
  );

  const toolGuide = isPi ? [
      "## `lark_doc` 操作速查（已绑定当前机器人与文档）",
      "只按本次触发的评论处理，正文和历史评论仅作参考。先 fetch 定位，逐次修改，修改后再 fetch 核实。",
      "command=fetch，可选 keyword；str_replace 传 pattern 和 content；block_replace / block_insert_after 传 blockId 和 content；block_delete 传 blockId。",
      "content 仅支持纯文本，不要替换含资源或复杂格式的块。未成功写入时如实说明，不得声称已修改。",
    ] : [
      "## `lark-cli` 精确操作速查（修改文档时严格按此语法）",
      "```bash",
      `# 1. 先读取带 block_id 与评论锚点的文档（返回中的 reference_map.comments 直接标注了 comment-id 对应的 block-id）`,
      `lark-cli --profile ${profile} docs +fetch --as bot --doc "${comment.fileToken}" --detail with-ids`,
      "",
      "# 2. 行内精确文本替换（最安全，适合局部简化/改词）",
      `lark-cli --profile ${profile} docs +update --as bot --doc "${comment.fileToken}" --command str_replace --pattern "旧文本片段" --content "新文本片段"`,
      "",
      "# 3. 整块替换（使用 +fetch 拿到的 block_id；默认 XML，传 --doc-format markdown 可写 Markdown）",
      `lark-cli --profile ${profile} docs +update --as bot --doc "${comment.fileToken}" --command block_replace --block-id "<block_id>" --doc-format markdown --content "替换后的新段落"`,
      "",
      "# 4. 在指定块后插入内容（--block-id -1 表示文末追加）",
      `lark-cli --profile ${profile} docs +update --as bot --doc "${comment.fileToken}" --command block_insert_after --block-id "<block_id>" --doc-format markdown --content "新增内容"`,
      "",
      "# 5. 删除指定块",
      `lark-cli --profile ${profile} docs +update --as bot --doc "${comment.fileToken}" --command block_delete --block-id "<block_id>"`,
      "```",
    ];
  sections.push(toolGuide.join("\n"));

  sections.push(
    [
      "## 文档信息",
      ...(document.title ? [`- 文档标题：${document.title}`] : []),
      `- 文档链接：${document.url}`,
      `- file_token：${comment.fileToken}`,
      `- file_type：${comment.fileType}`,
      `- comment_id：${comment.commentId}`,
      ...(comment.replyId ? [`- reply_id：${comment.replyId}`] : []),
    ].join("\n"),
  );

  if (context) {
    const commentLines: string[] = [
      "## 评论上下文",
      `- 评论类型：${context.isWhole ? "全文评论" : "划词局部评论"}`,
      ...(context.contentAnchorId
        ? [`- 评论锚点 ID（content_anchor_id）：${context.contentAnchorId}`]
        : []),
    ];
    if (context.quote) {
      commentLines.push("", "### 用户划词选中的原文", `> ${context.quote}`);
    }
    const allImages: string[] = [];
    if (context.replies.length > 0) {
      const { kept, omittedCount } = trimCommentReplies(
        context.replies,
        comment.replyId,
      );
      commentLines.push("", "### 评论对话记录");
      if (omittedCount > 0) {
        commentLines.push(
          `（较早的 ${omittedCount} 条回复已省略；如需完整历史请用 ${fetchHint} 查看 reference_map.comments）`,
        );
      }
      for (const reply of kept) {
        const speaker =
          selfOpenId && reply.userId === selfOpenId ? "你/机器人" : "用户";
        const triggerMark = reply.replyId === comment.replyId ? " [本次触发]" : "";
        const imgNote = reply.imageList?.length
          ? ` [附带 ${reply.imageList.length} 张图片: ${reply.imageList.join(", ")}]`
          : "";
        if (reply.imageList?.length) {
          allImages.push(...reply.imageList);
        }
        const replyText = reply.text
          ? trimText(reply.text, MAX_SINGLE_REPLY_CHARS)
          : "（无文字）";
        commentLines.push(
          `- [${speaker}]${triggerMark} (${reply.replyId || "reply"}): ${replyText}${imgNote}`,
        );
      }
    }
    if (allImages.length > 0) {
      commentLines.push(
        "",
        "### 评论配图说明",
        isPi
          ? "当前工具不能查看图片，请勿猜测图片内容。"
          : `评论包含图片资源（${allImages.join(", ")}）。若理解指令需要查看配图，可使用 \`lark-cli --profile ${profile} docs +media-download --as bot\` 下载后读取。`,
      );
    }
    if (context.latestText) {
      commentLines.push(
        "",
        "### 用户本次评论指令",
        trimText(context.latestText, MAX_SINGLE_REPLY_CHARS),
      );
    }
    sections.push(commentLines.join("\n"));
  } else {
    sections.push(
      [
        "## 评论上下文读取提示",
        `未能预先拉取评论详情，请先使用 ${fetchHint} 查看 reference_map.comments 中 comment-id="${comment.commentId}" 的评论内容后再处理。`,
      ].join("\n"),
    );
  }

  if (document.rawContent) {
    sections.push(
      [
        "## 文档正文纯文本（参考上下文）",
        "```text",
        trimDocumentText(document.rawContent, fetchHint),
        "```",
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}
