import type { CommentContext, DocumentSnapshot } from "../lark/types.js";

const LIMIT = 14_000;
const GAP = "\n\n[…中间略…]\n\n";
const flatten = (text: string) => text.replace(/\s+/gu, " ").trim();

// 保留段落分隔。每段空白压成一个字符，让折行的划词也能映射回正文。
function normalize(text: string) {
  return text.trim().replace(/\s+/gu, (s) => (/[\n\r]/.test(s) ? "\n" : " "));
}

function uniqueOffset(body: string, text: string) {
  const index = body.indexOf(text);
  if (index < 0) return "missing";
  return body.indexOf(text, index + 1) < 0 ? index : "ambiguous";
}

/** 锚点名不一定是有效块 ID，只有块内容也匹配时才用它消歧。 */
function locate(body: string, doc: DocumentSnapshot, context?: CommentContext) {
  const quote = flatten(context?.quote ?? "");
  const anchor = context?.contentAnchorId;
  const block =
    anchor &&
    (doc.anchorText ?? doc.blocks?.find((b) => b.id === anchor)?.text);
  const paragraph = flatten(block ?? "");
  if (quote) {
    const offset = uniqueOffset(body, quote);
    if (offset !== "ambiguous") return offset;
    if (typeof uniqueOffset(paragraph, quote) !== "number") return "ambiguous";
  }
  if (paragraph) {
    const start = uniqueOffset(body, paragraph);
    if (typeof start === "number") return { start, length: paragraph.length };
    return "ambiguous";
  }
  return anchor && !context?.isWhole ? "missing" : undefined;
}

/** 用中文相邻字和英文词定位候选片段。长单段也分窗，避免整段被截掉。 */
function relevantOffsets(body: string, question: string) {
  const terms = new Set<string>();
  for (const word of question
    .replace(/@ou_[\w-]+|@\S+(?=\s)/g, " ")
    .toLowerCase()
    .match(/[\p{Script=Han}]+|[a-z0-9_]+/gu) ?? []) {
    if (/^[a-z0-9_]/.test(word)) terms.add(word);
    else
      for (let i = 1; i < word.length; i++) terms.add(word.slice(i - 1, i + 1));
    if (terms.size >= 40) break;
  }
  const words = [...terms].slice(0, 40);
  const hits: { offset: number; score: number }[] = [];
  for (let start = 0; start < body.length; start += 500) {
    const part = body.slice(start, start + 550).toLowerCase();
    const score = words.reduce((n, w) => n + (part.includes(w) ? 1 : 0), 0);
    if (score)
      hits.push({ offset: start + Math.min(275, part.length / 2), score });
  }
  return hits.sort((a, b) => b.score - a.score).map((h) => h.offset);
}

function excerpts(body: string, question: string, focus?: number) {
  if (body.length <= LIMIT) return [body];
  const ranges: { start: number; end: number }[] = [];
  function add(offset: number, width: number) {
    const start = Math.max(
      0,
      Math.min(body.length - width, Math.floor(offset - width / 2)),
    );
    if (ranges.some((r) => start < r.end && start + width > r.start)) return;
    ranges.push({ start, end: start + width });
  }
  if (focus !== undefined) add(focus, 7600);
  const count = focus === undefined ? 4 : 3;
  const size = focus === undefined ? 3400 : 3100;
  for (const offset of [
    ...relevantOffsets(body, question.slice(0, 2000)),
    0,
    body.length,
    body.length / 2,
  ]) {
    if (ranges.length === count) break;
    add(offset, size);
  }
  return ranges.map(({ start, end }) => body.slice(start, end).trim());
}

export interface Passage {
  parts: string[];
  partial: boolean;
  focus?: string;
  commentOnly?: string;
  clarification?: string;
}

export function selectPassage(
  doc: DocumentSnapshot,
  context?: CommentContext,
): Passage {
  const body = normalize(doc.rawContent ?? "");
  if (!body) {
    const reason =
      doc.readStatus === "empty"
        ? "这篇文档没有可读取的文字。"
        : doc.fileType !== "docx"
          ? "当前文件类型只支持读取评论。"
          : "这次没能读到文档正文。";
    if (
      doc.readStatus !== "empty" &&
      (context?.quote || doc.fileType !== "docx")
    ) {
      return {
        parts: context?.quote ? [context.quote] : [],
        partial: true,
        commentOnly: reason,
      };
    }
    return {
      parts: [],
      partial: true,
      clarification:
        reason +
        (doc.readStatus === "empty"
          ? "请先补充正文，再 @ 我。"
          : "请确认我有文档阅读权限后再试。"),
    };
  }
  const location = locate(body.replaceAll("\n", " "), doc, context);
  if (location === "ambiguous")
    return {
      parts: [],
      partial: true,
      clarification:
        "正文里有多处相同的文字。请连同前后一句重新划选，方便我确认你指的是哪一处。",
    };
  if (location === "missing")
    return {
      parts: [],
      partial: true,
      clarification: "在当前正文里没能定位划选的文字。请重新划选要讨论的段落。",
    };
  // 相同划词出现多次时，只将锚点对应的那一个段落作为回答和引用依据。
  if (typeof location === "object") {
    const paragraph = body.slice(
      location.start,
      location.start + location.length,
    );
    const quote = flatten(context?.quote ?? "");
    const offset = paragraph.replaceAll("\n", " ").indexOf(quote);
    const start = Math.max(
      0,
      Math.min(offset - 2000, paragraph.length - LIMIT),
    );
    const selected = paragraph.slice(start, start + LIMIT);
    return {
      parts: [selected],
      partial: true,
      focus: selected.slice(
        Math.max(0, offset - start - 200),
        offset - start + quote.length + 200,
      ),
    };
  }
  const focus =
    location === undefined
      ? undefined
      : location +
        Math.min(1800, Math.floor((context?.quote?.length ?? 0) / 2));
  return {
    parts: excerpts(body, context?.latestText ?? "", focus),
    partial: body.length > LIMIT,
    focus:
      location === undefined
        ? undefined
        : body.slice(
            Math.max(0, location - 200),
            location + Math.min(1000, context?.quote?.length ?? 0) + 200,
          ),
  };
}

/** 划词任务只允许改被选中的一个普通文本块。富文本和跨块选区保留为建议。 */
export function selectionBlocks(
  doc: DocumentSnapshot,
  context: CommentContext,
) {
  const blocks = doc.blocks ?? [];
  const quote = flatten(context.quote ?? "");
  if (!quote && !context.contentAnchorId) return blocks;
  const matches = blocks.filter((b) =>
    quote ? flatten(b.text).includes(quote) : b.id === context.contentAnchorId,
  );
  if (context.contentAnchorId) {
    const anchor = blocks.find((b) => b.id === context.contentAnchorId);
    if (
      anchor ||
      doc.anchorText ||
      !quote ||
      typeof uniqueOffset(flatten(doc.rawContent ?? ""), quote) !== "number"
    )
      return matches.filter((b) => b.id === context.contentAnchorId);
  }
  return matches.length === 1 ? matches : [];
}

export function formatPassage(passage: Passage) {
  if (passage.clarification) return passage.clarification;
  if (passage.commentOnly)
    return (
      passage.commentOnly +
      "仅根据当前划词和本楼评论作答。不要推断其他段落的内容，不能判断全文是否提及。source 和 edits 留空。"
    );
  const label = passage.partial
    ? "以下仅为正文片段，彼此可能不相邻。找不到依据时只说“在这些片段里没找到”，不能断言全文未提及。"
    : "以下为本次读取的正文。";
  return [
    passage.focus && `划词所在位置及前后文\n${passage.focus}`,
    label,
    passage.parts.join(GAP),
  ]
    .filter(Boolean)
    .join("\n");
}

export function verifiedQuote(passage: Passage, quote: string) {
  const text = flatten(quote);
  return !!text && passage.parts.some((part) => flatten(part).includes(text));
}
