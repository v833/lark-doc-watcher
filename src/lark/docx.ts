import type * as Lark from "@larksuiteoapi/node-sdk";
import type { ChangePlan, CommentContext } from "./types.js";

/** 仅暴露无富文本的单段普通文本块，避免在替换时丢失图文、链接和已有样式。 */
export function docxApi(client: Lark.Client) {
  return {
    async snapshot(
      document_id: string,
      includeEditableBlocks = true,
      selection?: Pick<CommentContext, "quote" | "contentAnchorId">,
    ) {
      const path = { document_id };
      const { document, documentBlock } = client.docx.v1;
      const [meta, raw] = await Promise.allSettled([
        document.get({ path }),
        document.rawContent({ path }),
      ]);
      const info =
        meta.status === "fulfilled" && !meta.value.code
          ? meta.value.data?.document
          : undefined;
      const rawContent =
        raw.status === "fulfilled" && !raw.value.code
          ? raw.value.data?.content?.trim()
          : undefined;
      const revision = info?.revision_id;
      if (!rawContent) {
        const readStatus =
          rawContent === undefined
            ? ("unavailable" as const)
            : ("empty" as const);
        return {
          title: info?.title?.trim(),
          revision,
          rawContent,
          readStatus,
          blocks: [],
        };
      }
      const blocks: { id: string; text: string }[] = [];
      if (includeEditableBlocks && revision && revision > 0 && documentBlock) {
        let page_token: string | undefined;
        try {
          for (let page = 0; page < 5; page++) {
            const res = await documentBlock.list({
              path,
              params: {
                document_revision_id: revision,
                page_size: 500,
                page_token,
              },
            });
            if (res.code || !res.data) break;
            for (const b of res.data.items ?? []) {
              const elements = b.text?.elements;
              if (!b.block_id || b.block_type !== 2 || elements?.length !== 1)
                continue;
              const run = elements[0]?.text_run;
              if (
                !run?.content ||
                Object.values(run.text_element_style ?? {}).some((v) =>
                  Array.isArray(v) ? v.length > 0 : !!v,
                )
              )
                continue;
              blocks.push({ id: b.block_id, text: run.content });
            }
            if (!res.data.has_more || !res.data.page_token) break;
            page_token = res.data.page_token;
          }
        } catch {
          console.warn("[Docx] 块读取不完整，未加载的块不可编辑");
        }
      }
      const block_id = selection?.contentAnchorId;
      const quote = selection?.quote?.replace(/\s+/gu, " ").trim();
      const flat = rawContent.replace(/\s+/gu, " ");
      let anchorText: string | undefined;
      if (
        block_id &&
        revision &&
        documentBlock?.get &&
        !blocks.some((b) => b.id === block_id) &&
        (!quote || flat.indexOf(quote) !== flat.lastIndexOf(quote))
      ) {
        // 仅缺少划词或有重名文本时补读一次锚点。富文本只用于阅读。
        try {
          const res = await documentBlock.get({
            path: { document_id, block_id },
            params: { document_revision_id: revision },
          });
          const block = res.data?.block;
          const elements = block?.text?.elements;
          if (
            !res.code &&
            block?.block_id === block_id &&
            elements?.every((e) => e.text_run)
          ) {
            anchorText = elements.map((e) => e.text_run!.content).join("");
          }
        } catch {
          /* 无法验证的锚点留给用户澄清。 */
        }
      }
      return {
        title: info?.title?.trim(),
        revision,
        rawContent,
        blocks,
        ...(anchorText ? { anchorText } : {}),
      };
    },
    async applyChanges(
      document_id: string,
      plan: ChangePlan,
      client_token: string,
    ) {
      const res = await client.docx.v1.documentBlock.batchUpdate({
        path: { document_id },
        params: { document_revision_id: plan.revision, client_token },
        data: {
          requests: plan.edits.map((edit) => ({
            block_id: edit.blockId,
            update_text_elements: {
              elements: [{ text_run: { content: edit.after } }],
            },
          })),
        },
      });
      if (res.code) throw Error(`Docx 更新失败 ${res.code}`);
      return res.data?.document_revision_id;
    },
  };
}
