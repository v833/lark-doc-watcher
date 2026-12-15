import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LarkBotConfig } from "../config.js";
import type {
  CommentContext,
  CommentReplyItem,
  IncomingDocComment,
} from "../lark/types.js";
import { buildCommentPrompt } from "./prompt-builder.js";

function makeBotConfig(): LarkBotConfig {
  return {
    id: "ceo-assistant",
    name: "CEO 助理",
    appId: "cli_test",
    appSecret: "sec_test",
    larkProfile: "ceo-assistant",
    engine: "claude",
    cwd: process.cwd(),
    role: "CEO 助理",
  };
}

function makeComment(overrides?: Partial<IncomingDocComment>): IncomingDocComment {
  return {
    eventId: "ev_1",
    fileToken: "doc_1",
    fileType: "docx",
    commentId: "c1",
    replyId: "r_target",
    senderOpenId: "ou_user",
    senderUnionId: "on_user",
    mentionedBot: true,
    ...overrides,
  };
}

function makeContext(replies: CommentReplyItem[], latestText: string): CommentContext {
  return { commentId: "c1", isWhole: false, replies, latestText };
}

const document = {
  fileToken: "doc_1",
  fileType: "docx" as const,
  url: "https://feishu.cn/docx/doc_1",
};

describe("buildCommentPrompt", () => {
  it("超长评论历史被裁剪并保留时间顺序，注明省略条数", () => {
    const replies: CommentReplyItem[] = [];
    for (let i = 0; i < 20; i += 1) {
      replies.push({
        replyId: `r_${i}`,
        text: `回复 ${i} ${"x".repeat(800)}`,
      });
    }
    const prompt = buildCommentPrompt({
      botConfig: makeBotConfig(),
      comment: makeComment({ replyId: "r_19" }),
      context: makeContext(replies, "@CEO 处理"),
      document,
    });

    assert.ok(prompt.includes("条回复已省略"));
    // 最新回复必须保留且出现在较早保留回复之后。
    const idxOld = prompt.indexOf("(r_0)");
    const idxNew = prompt.indexOf("(r_19)");
    assert.ok(idxNew > 0);
    if (idxOld >= 0) assert.ok(idxOld < idxNew);
  });

  it("触发回复被挤出窗口时强制补回且保持原时间位置", () => {
    const replies: CommentReplyItem[] = [
      { replyId: "r_0", text: "最早" },
      { replyId: "r_target", text: `触发回复 ${"y".repeat(9_000)}` },
      { replyId: "r_2", text: "较新的回复 A" },
      { replyId: "r_3", text: "较新的回复 B" },
    ];
    const prompt = buildCommentPrompt({
      botConfig: makeBotConfig(),
      comment: makeComment({ replyId: "r_target" }),
      context: makeContext(replies, "@CEO 处理"),
      document,
    });

    const idxTarget = prompt.indexOf("(r_target)");
    const idxA = prompt.indexOf("(r_2)");
    const idxB = prompt.indexOf("(r_3)");
    assert.ok(idxTarget > 0, "触发回复应被保留");
    assert.ok(idxTarget < idxA, "触发回复应排在其后的较新回复之前");
    assert.ok(idxA < idxB, "较新回复保持原顺序");
  });

  it("本次评论指令超长时被截断，不会撑爆 prompt", () => {
    const longInstruction = `@CEO ${"指令内容".repeat(2_000)}`;
    const prompt = buildCommentPrompt({
      botConfig: makeBotConfig(),
      comment: makeComment({ replyId: "r_target" }),
      context: makeContext(
        [{ replyId: "r_target", text: longInstruction }],
        longInstruction,
      ),
      document,
    });

    const marker = "### 用户本次评论指令\n";
    const start = prompt.indexOf(marker);
    assert.ok(start >= 0);
    const section = prompt.slice(start + marker.length).split("\n\n")[0] ?? "";
    assert.ok(section.length <= 2_001, `指令段落长度应受上限约束，实际 ${section.length}`);
  });
});
