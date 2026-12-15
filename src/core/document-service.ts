import { z } from "zod";
import { verifiedQuote, type Passage } from "./passage.js";
import type {
  ChangePlan,
  DocumentSnapshot,
  LarkDocBot,
} from "../lark/types.js";
import type { TaskRepository, Task } from "./state-store.js";
import type { LarkBotConfig } from "../config.js";

const proposal = z.strictObject({
  answer: z.string().trim().min(1),
  source: z.string().trim().optional(),
  edits: z
    .array(
      z.strictObject({
        blockId: z.string().min(1),
        before: z.string().min(1),
        after: z.string().min(1).max(10000),
      }),
    )
    .max(20)
    .default([]),
});
export function parseProposal(text: string) {
  const clean = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  if (!clean.startsWith("{"))
    return { answer: clean, edits: [], source: undefined };
  return proposal.parse(JSON.parse(clean));
}
function matches(
  plan: ChangePlan,
  snapshot: DocumentSnapshot,
  side: "before" | "after",
) {
  return plan.edits.every((edit) =>
    snapshot.blocks?.some(
      (b) => b.id === edit.blockId && b.text === edit[side],
    ),
  );
}
function preview(task: Task, plan: ChangePlan) {
  task.preview = plan;
  return [
    `待确认，尚未修改正文。版本 ${plan.revision}`,
    ...plan.edits.map(
      (e, i) => `${i + 1}. ${e.blockId}\n原文：${e.before}\n拟改：${e.after}`,
    ),
    `请在本楼 @ 我并回复“确认 ${task.id}”或“取消 ${task.id}”。部分确认可追加序号，如“确认 ${task.id} 1,3”。`,
  ].join("\n");
}
export class DocumentService {
  constructor(private store: TaskRepository) {}
  async verify(task: Task, bot: LarkDocBot) {
    const current = await bot
      .getDocumentSnapshot(task.comment.fileToken, task.comment.fileType)
      .catch(() => undefined);
    if (
      task.plan &&
      current?.revision &&
      current.revision > task.plan.revision &&
      matches(task.plan, current, "after")
    ) {
      task.revision ??= current.revision;
      this.store.change(task, "DOCUMENT_UPDATED");
    } else this.store.change(task, "MANUAL_REVIEW", "write_unverified");
  }
  async apply(
    task: Task,
    bot: LarkDocBot,
    plan: ChangePlan,
    signal: AbortSignal,
  ) {
    if (!bot.applyChanges || task.comment.fileType !== "docx")
      return "此资源不支持受控修改，未写入。";
    signal.throwIfAborted();
    const current = await bot.getDocumentSnapshot(
      task.comment.fileToken,
      task.comment.fileType,
    );
    if (!matches(plan, current, "before") || !current.revision)
      return "目标段落已变化或无法读取，未修改正文。请重新发起请求并确认最新内容。";
    if (current.revision !== plan.revision) {
      if (task.sourceId && !task.approvedFrom)
        return "文档版本已变化，撤销已停止，请人工核对。";
      return `文档版本已变化，未修改正文。请重新确认。\n${preview(task, { ...plan, revision: current.revision })}`;
    }
    signal.throwIfAborted();
    task.plan = plan;
    this.store.change(task, "VERIFY_REQUIRED");
    try {
      task.revision = await bot.applyChanges(
        task.comment.fileToken,
        plan,
        task.id,
      );
    } catch {
      /* 即使请求超时，飞书也可能已写入，先回读。 */
    }
    await this.verify(task, bot);
    return task.answer!;
  }
  async handle(
    task: Task,
    bot: LarkDocBot,
    role: LarkBotConfig,
    doc: DocumentSnapshot,
    text: string,
    signal: AbortSignal,
    passage: Passage,
  ) {
    const { answer, edits, source } = parseProposal(text);
    if (source && (source.length > 120 || !verifiedQuote(passage, source)))
      return "我没能在本次读取的正文中核实这条引文。能划选相关句子再问一次吗？";
    if (passage.commentOnly)
      return `${passage.commentOnly}以下仅依据评论和划词。\n${answer}`;
    if (!edits.length)
      return source && !answer.includes(source)
        ? `${answer}\n\n原文「${source}」`
        : answer;
    if (role.editMode === "suggest" || !doc.revision || doc.fileType !== "docx")
      return `仅供建议，未写入。\n${answer}`;
    const plan = { revision: doc.revision, edits };
    if (
      new Set(edits.map((e) => e.blockId)).size !== edits.length ||
      edits.some((e) => e.before === e.after || !e.after.trim()) ||
      !matches(plan, doc, "before")
    )
      return "无法精确定位修改内容，未修改正文。请确认目标段落。";
    if (role.editMode === "approval")
      return `${answer}\n${preview(task, plan)}`;
    task.answer = `已核实修改。${answer}\n撤销请在本楼 @ 我并回复“撤销 ${task.id}”。`;
    return this.apply(task, bot, plan, signal);
  }
  async command(
    task: Task,
    bot: LarkDocBot,
    role: LarkBotConfig,
    text: string,
    signal: AbortSignal,
  ) {
    const match =
      /^(?:@\S+?\s*)?(确认|取消|撤销)\s+([a-f0-9-]{36})(?:\s+([0-9,，]+))?$/i.exec(
        text.trim(),
      );
    if (!match)
      return /^(?:@\S+\s*)?(确认|取消|撤销)\s+[a-f0-9-]{8,}/i.test(text)
        ? "操作格式有误，未执行。"
        : undefined;
    const [, action, id, selection] = match;
    const original = this.store.byId(id!);
    const c = task.comment;
    if (
      !original ||
      original.phase !== "COMPLETED" ||
      original.botId !== role.id ||
      original.appId !== role.appId ||
      !c.senderOpenId ||
      original.comment.senderOpenId !== c.senderOpenId ||
      original.comment.fileToken !== c.fileToken ||
      original.comment.commentId !== c.commentId ||
      original.consumedBy ||
      role.editMode === "suggest"
    )
      return "此操作不可用，请由原发起人在原评论楼确认。";
    const plan =
      action === "撤销" && original.revision && original.plan
        ? {
            revision: original.revision,
            edits: original.plan.edits.map((e) => ({
              blockId: e.blockId,
              before: e.after,
              after: e.before,
            })),
          }
        : action === "撤销"
          ? undefined
          : original.preview;
    if (!plan) return "未找到对应变更。";
    if (selection) {
      const indices = selection.split(/[,，]/).map(Number);
      if (indices.some((i) => i < 1 || i > plan.edits.length))
        return "条目序号无效。";
      plan.edits = plan.edits.filter((_, i) => indices.includes(i + 1));
    }
    task.sourceId = original.id;
    if (action === "取消") return "已取消修改计划。";
    if (action === "确认") task.approvedFrom = original.id;
    task.answer = `已${action === "撤销" ? "撤销" : "应用"}并核实 ${plan.edits.length} 处修改。任务 ${task.id}`;
    return this.apply(task, bot, plan, signal);
  }
}
