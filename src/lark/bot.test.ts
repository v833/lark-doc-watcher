import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildLarkDocUrl,
  extractReplyElementsText,
  fitLarkCommentText,
  LARK_COMMENT_LIMIT,
  parseLarkCommentContext,
  splitLarkCommentChunks,
} from "./bot.js";

describe("lark bot helpers", () => {
  it("提取评论回复中的 text_run、person 与 docs_link 文本", () => {
    const text = extractReplyElementsText([
      { type: "person", person: { user_id: "ou_ceo" } },
      { type: "text_run", text_run: { text: " 请帮我简化这段，参考 " } },
      { type: "docs_link", docs_link: { url: "https://feishu.cn/docx/abc" } },
    ]);
    assert.equal(text, "@ou_ceo 请帮我简化这段，参考 https://feishu.cn/docx/abc");
  });

  it("解析划词评论的 contentAnchorId、quote、配图与多条回复并精准定位本次触发回复", () => {
    const ctx = parseLarkCommentContext("cmt_1", "rep_2", {
      is_whole: false,
      extra: { content_anchor_id: "doxcnAnchor123" },
      quote: "核心结论：通过 OCCT 砍掉 80% 耗时。",
      reply_list: {
        replies: [
          {
            reply_id: "rep_1",
            user_id: "ou_u1",
            extra: { image_list: ["img_token_1"] },
            content: { elements: [{ type: "text_run", text_run: { text: "这里太长了" } }] },
          },
          {
            reply_id: "rep_2",
            user_id: "ou_u1",
            content: {
              elements: [{ type: "text_run", text_run: { text: "@CEO 简化一下" } }],
            },
          },
        ],
      },
    });

    assert.equal(ctx.isWhole, false);
    assert.equal(ctx.contentAnchorId, "doxcnAnchor123");
    assert.equal(ctx.quote, "核心结论：通过 OCCT 砍掉 80% 耗时。");
    assert.equal(ctx.replies.length, 2);
    assert.deepEqual(ctx.replies[0]?.imageList, ["img_token_1"]);
    assert.equal(ctx.latestText, "@CEO 简化一下");
  });

  it("支持以分页拉取的 fullRepliesOverride 替换截断的内联回复列表", () => {
    const ctx = parseLarkCommentContext(
      "cmt_1",
      "rep_9",
      { is_whole: false, quote: "原文", reply_list: { replies: [] } },
      [
        { replyId: "rep_1", userId: "ou_u1", text: "第一轮" },
        { replyId: "rep_9", userId: "ou_u1", text: "@QA 第九轮追评" },
      ],
    );
    assert.equal(ctx.replies.length, 2);
    assert.equal(ctx.latestText, "@QA 第九轮追评");
  });

  it("超长回复按段落/标点切分为带序号的多段且每段不超过 Lark 上限", () => {
    const shortChunks = splitLarkCommentChunks("简短回复内容");
    assert.deepEqual(shortChunks, ["简短回复内容"]);

    const para1 = `第一段分析：${"要点说明。".repeat(80)}`;
    const para2 = `第二段分析：${"补充细节。".repeat(80)}`;
    const para3 = `第三段分析：${"最终建议。".repeat(80)}`;
    const longText = [para1, para2, para3].join("\n\n");

    const chunks = splitLarkCommentChunks(longText, 500);
    assert.ok(chunks.length >= 3);
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      assert.ok(chunk.startsWith(`[${i + 1}/${chunks.length}]\n`));
      assert.ok(chunk.length <= LARK_COMMENT_LIMIT);
    }
    const joined = chunks.map((c) => c.replace(/^\[\d+\/\d+\]\n/, "")).join("\n");
    assert.ok(joined.includes("第一段分析："));
    assert.ok(joined.includes("第二段分析："));
    assert.ok(joined.includes("第三段分析："));
  });

  it("按 Lark 上限截断超长评论并构造正确文档 URL", () => {
    assert.equal(fitLarkCommentText("abcdef", 5), "abcd…");
    assert.equal(buildLarkDocUrl("tok123", "docx"), "https://feishu.cn/docx/tok123");
    assert.equal(buildLarkDocUrl("tok456", "doc"), "https://feishu.cn/docs/tok456");
  });
});
