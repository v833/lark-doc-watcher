import assert from "node:assert/strict";
import { it } from "node:test";
import type { DocumentSnapshot, CommentContext } from "../lark/types.js";
import { selectPassage, formatPassage, verifiedQuote } from "./passage.js";

const doc: DocumentSnapshot = { fileToken: "d", fileType: "docx", url: "test" };
const context: CommentContext = {
  commentId: "c",
  isWhole: false,
  latestText: "今天能用吗？",
  replies: [],
  quote: "下一个工作日",
};
const padding = "此处是无关文字。\n".repeat(3500);
const paragraph = "申请通过后，\n权限在下一个工作日生效。\n假日顺延。";

for (const [where, rawContent] of [
  ["开头", paragraph + padding],
  ["中间", padding + paragraph + padding],
  ["末尾", padding + paragraph],
] as const) {
  it(`长文${where}划词包含所在段落和相邻段落`, () => {
    const p = selectPassage({ ...doc, rawContent }, context);
    assert.ok(p.parts[0]?.includes(paragraph));
    assert.ok(p.partial);
    assert.ok(p.parts.join("").length <= 14000);
    assert.match(formatPassage(p), /仅为正文片段/);
    assert.equal(verifiedQuote(p, "权限在下一个工作日生效。"), true);
    assert.equal(verifiedQuote(p, "权限在当天生效。"), false);
  });
}
it("无划词时按问题找到长单段深处的中文和英文关键词", () => {
  const body = "甲".repeat(21700) + "批量导出仅支持 DXF。" + "乙".repeat(46000);
  for (const latestText of [
    "@文档助理 批量导出支持哪些格式？",
    "是否支持 dxf？",
  ]) {
    const p = selectPassage(
      { ...doc, rawContent: body },
      { ...context, isWhole: true, quote: undefined, latestText },
    );
    assert.ok(verifiedQuote(p, "批量导出仅支持 DXF。"));
  }
});
it("重复划词只接受同时命中块号和内容的唯一段落", () => {
  const rawContent = "开通后下一个工作日失效。\n" + padding + paragraph;
  const c = { ...context, contentAnchorId: "target" };
  assert.match(selectPassage({ ...doc, rawContent }, c).clarification!, /多处/);
  const p = selectPassage(
    {
      ...doc,
      rawContent,
      blocks: [{ id: "target", text: "权限在下一个工作日生效。" }],
    },
    c,
  );
  assert.match(p.focus!, /生效/);
  assert.doesNotMatch(p.focus!, /失效/);
  assert.equal(verifiedQuote(p, "开通后下一个工作日失效。"), false);
  assert.equal(verifiedQuote(p, "权限在下一个工作日生效。"), true);
  assert.match(
    selectPassage({ ...doc, rawContent, anchorText: "另一个段落" }, c)
      .clarification!,
    /多处/,
  );
});
it("划词的换行和连续空格不影响定位，消失的划词不会被相似文本替换", () => {
  const d = { ...doc, rawContent: paragraph.replace("，\n", "，  \r\n ") };
  assert.ok(selectPassage(d, { ...context, quote: "通过后， 权限" }).focus);
  assert.match(
    selectPassage(d, { ...context, quote: "两个工作日" }).clarification!,
    /重新划选/,
  );
});
it("引文不能跨越省略区间，不能来自评论提问本身", () => {
  const p = { partial: true, parts: ["仅限", "周末"] };
  assert.equal(verifiedQuote(p, "仅限周末"), false);
  assert.equal(verifiedQuote(p, context.latestText), false);
});
