import assert from "node:assert/strict";
import { it } from "node:test";
import { createLarkCommentApi } from "./comment-api.js";
import { parseLarkCommentContext } from "./comment-parse.js";

const reply = (reply_id: string, text = "") => ({
  reply_id,
  content: { elements: [{ type: "text_run", text_run: { text } }] },
});
const raw = {
  comment_id: "c",
  reply_list: { replies: [reply("r1", "旧"), reply("r3", "新")] },
};
const event = {
  fileToken: "d",
  fileType: "docx" as const,
  commentId: "c",
  replyId: "r2",
  eventId: "e",
  senderOpenId: "u",
  senderUnionId: "",
  mentionedBot: true,
};
function api(list: () => unknown) {
  return createLarkCommentApi(
    {
      drive: {
        fileComment: { list: async () => ({ data: { items: [raw] } }) },
        fileCommentReply: { list },
      },
    } as never,
    { fitText: (t) => t, splitChunks: (t) => [t] },
  );
}
it("missing-target-reply: missing, empty and image-only never borrow a different instruction", () => {
  assert.equal(parseLarkCommentContext("c", "r2", raw).latestText, "");
  for (const extra of [{}, { image_list: ["img"] }]) {
    const ctx = parseLarkCommentContext("c", "r2", {
      reply_list: { replies: [{ ...reply("r2"), extra }, reply("r3", "新")] },
    });
    assert.equal(ctx.latestText, "");
    assert.equal(ctx.status, "empty");
  }
  assert.equal(parseLarkCommentContext("c", "", raw).latestText, "旧");
});
it("prefers a shorter page with an exact match", async () => {
  const ctx = await api(() => ({
    data: { items: [reply("r2", "正确")] },
  })).getCommentContext(event);
  assert.equal(ctx.latestText, "正确");
});
it("distinguishes missing, failed and capped pagination", async () => {
  assert.equal(
    (await api(() => ({ data: { items: [] } })).getCommentContext(event))
      .status,
    "missing",
  );
  let pages = 0;
  for (const list of [
    () => {
      throw Error("offline");
    },
    () => ({ code: 42 }),
    () => ({ data: { has_more: true, page_token: String(++pages) } }),
  ]) {
    const ctx = await api(list).getCommentContext(event);
    assert.equal(ctx.status, "incomplete");
    assert.equal(ctx.latestText, "");
  }
  assert.equal(pages, 10);
});
