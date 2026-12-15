import { it } from "node:test";
import assert from "node:assert/strict";
import { docxApi } from "./docx.js";
import { createLarkCommentApi } from "./comment-api.js";
import { ReplyRejected, type IncomingDocComment } from "./types.js";

it("SDK pins block pages and updates to the snapshot revision, excluding rich text", async () => {
  const pageParams: unknown[] = [];
  const block = (id: string, style?: unknown) => ({
    block_id: id,
    block_type: 2,
    text: {
      elements: [{ text_run: { content: "原文", text_element_style: style } }],
    },
  });
  let sent: unknown;
  const api = docxApi({
    docx: {
      v1: {
        document: {
          get: async () => ({
            data: { document: { title: "方案", revision_id: 17 } },
          }),
          rawContent: async () => ({ data: { content: "正文" } }),
        },
        documentBlock: {
          list: async ({ params }: { params: unknown }) => {
            pageParams.push(params);
            return {
              data:
                pageParams.length === 1
                  ? {
                      items: [
                        block("link", { link: { url: "doc" } }),
                        block("bold", { bold: true }),
                      ],
                      has_more: true,
                      page_token: "p2",
                    }
                  : {
                      items: [block("plain", { bold: false, comment_ids: [] })],
                    },
            };
          },
          batchUpdate: async (input: unknown) => {
            sent = input;
            return { code: 0, data: { document_revision_id: 18 } };
          },
        },
      },
    },
  } as never);
  const readOnly = await api.snapshot("doc", false);
  assert.equal(readOnly.rawContent, "正文");
  assert.equal(pageParams.length, 0);
  const doc = await api.snapshot("doc");
  assert.deepEqual(doc, {
    title: "方案",
    rawContent: "正文",
    revision: 17,
    blocks: [{ id: "plain", text: "原文" }],
  });
  assert.deepEqual(pageParams[1], {
    page_token: "p2",
    document_revision_id: 17,
    page_size: 500,
  });
  const revision = await api.applyChanges(
    "doc",
    {
      revision: 17,
      edits: [{ blockId: "plain", before: "原文", after: "新文" }],
    },
    "once",
  );
  assert.equal(revision, 18);
  assert.deepEqual(sent, {
    path: { document_id: "doc" },
    params: { document_revision_id: 17, client_token: "once" },
    data: {
      requests: [
        {
          block_id: "plain",
          update_text_elements: {
            elements: [{ text_run: { content: "新文" } }],
          },
        },
      ],
    },
  });
});

it("SDK 区分空白正文和正文读取失败", async () => {
  const responses = [
    { data: { content: "  \n " } },
    { code: 403 },
    { data: {} },
    undefined,
  ];
  const api = docxApi({
    docx: {
      v1: {
        document: {
          get: async () => ({}),
          rawContent: async () => {
            const res = responses.shift();
            if (!res) throw Error("offline");
            return res;
          },
        },
      },
    },
  } as never);
  for (const expected of ["empty", "unavailable", "unavailable", "unavailable"])
    assert.equal((await api.snapshot("doc")).readStatus, expected);
});
it("只读模式仅在重复划词时按版本补读锚点，不加载全量块", async () => {
  let reads = 0;
  const api = docxApi({
    docx: {
      v1: {
        document: {
          get: async () => ({ data: { document: { revision_id: 12 } } }),
          rawContent: async () => ({
            data: { content: "首次申请即生效。\n续期申请次日生效。" },
          }),
        },
        documentBlock: {
          get: async (opts: unknown) => {
            reads++;
            assert.deepEqual(opts, {
              path: { document_id: "doc", block_id: "b" },
              params: { document_revision_id: 12 },
            });
            return {
              data: {
                block: {
                  block_id: "b",
                  text: {
                    elements: [
                      { text_run: { content: "续期申请" } },
                      { text_run: { content: "次日生效。" } },
                    ],
                  },
                },
              },
            };
          },
        },
      },
    },
  } as never);
  await api.snapshot("doc", false, { quote: "首次申请", contentAnchorId: "b" });
  assert.equal(reads, 0);
  const selected = await api.snapshot("doc", false, {
    quote: "生效",
    contentAnchorId: "b",
  });
  assert.equal(reads, 1);
  assert.ok(
    "anchorText" in selected && selected.anchorText === "续期申请次日生效。",
  );
  assert.deepEqual(selected.blocks, []);
});

it("SDK distinguishes a confirmed chunk, rejection and unknown receipt", async () => {
  const event: IncomingDocComment = {
    fileToken: "d",
    fileType: "docx",
    commentId: "c",
    replyId: "r",
    eventId: "e",
    senderOpenId: "u",
    senderUnionId: "",
    mentionedBot: true,
  };
  const responses = [
    { code: 0, data: { reply_id: "new" } },
    { code: 400 },
    { data: {} },
  ];
  const api = createLarkCommentApi(
    {
      drive: { fileCommentReply: { create: async () => responses.shift() } },
    } as never,
    { splitChunks: (t) => [t], fitText: (t) => t },
  );
  assert.equal(await api.sendChunk(event, "yes"), "new");
  await assert.rejects(api.sendChunk(event, "no"), ReplyRejected);
  await assert.rejects(api.sendChunk(event, "unknown"), /回执缺失/);
});
