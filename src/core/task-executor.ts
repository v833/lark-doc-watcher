import type { LarkBotConfig, LarkWatcherConfig } from "../config.js";
import type { CliRunResult } from "../cli/types.js";
import type {
  CommentContext,
  LarkDocBot,
  DocumentSnapshot,
  IncomingDocComment,
} from "../lark/types.js";
import { buildCommentPrompt } from "./prompt-builder.js";
import { SessionManager } from "./session-manager.js";
import { DocumentService } from "./document-service.js";
import { selectPassage, selectionBlocks } from "./passage.js";
import { readTrigger } from "./context-builder.js";
import { ReplyService } from "./reply-service.js";
import type { TaskRepository, Task } from "./state-store.js";

export interface CommentExecutionRequest {
  botConfig: LarkBotConfig;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  sessionId?: string;
  signal?: AbortSignal;
  comment: IncomingDocComment;
  document: DocumentSnapshot;
  onTool?: () => void;
}
export type CommentExecutor = (
  r: CommentExecutionRequest,
) => Promise<CliRunResult>;
export interface CommentHandlerOptions {
  config: LarkWatcherConfig;
  stateStore: TaskRepository;
  executeAgent: CommentExecutor;
  isSessionUnavailable?: (bot: LarkBotConfig, message: string) => boolean;
}

// 提问或没有明确编辑动作的评论不向模型提供可写块。确认和撤销单独处理。
function requestsEdit(text: string) {
  if (
    /[?？]|(?:吗|呢)[。！!\s]*$|什么|请问|解释|是否|如何|怎么|建议|(?:不要|请勿|不用|别|不必|无需|不能|禁止).{0,5}(?:改|写|动|删|替换|润色)|只(?:回答|回复|读|看)/i.test(
      text,
    )
  )
    return false;
  return /修改|改成|改为|改写|重写|改一下|改下|改掉|替换|润色|精简|简化|缩短|扩写|补充|修正|修订|纠正|优化|调整|更新|写入|\b(?:edit|rewrite|replace|revise|simplify|shorten)\b/i.test(
    text,
  );
}

export class TaskExecutor {
  private readonly sessions: SessionManager;
  private readonly replies: ReplyService;
  private readonly documents: DocumentService;

  constructor(private readonly opts: CommentHandlerOptions) {
    this.sessions = new SessionManager(
      opts.stateStore,
      opts.config.reuseSession,
    );
    this.replies = new ReplyService(opts.stateStore);
    this.documents = new DocumentService(opts.stateStore);
  }

  private async ask(
    task: Task,
    bot: LarkBotConfig,
    document: DocumentSnapshot,
    prompt: string,
    signal: AbortSignal,
  ) {
    const session = this.sessions.open(bot, task.comment);
    const started = Date.now();
    const deadline =
      started + (bot.timeoutMs ?? this.opts.config.cli.timeoutMs);
    let usedTool = false;
    const invoke = async (sessionId?: string) => {
      signal.throwIfAborted();
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) throw Error("任务超时");
      task.attempts++;
      this.opts.stateStore.save(task, "RUNNING");
      const result = await this.opts.executeAgent({
        botConfig: bot,
        prompt,
        cwd: bot.cwd,
        timeoutMs,
        sessionId,
        signal,
        comment: task.comment,
        document,
        onTool: () => {
          usedTool = true;
        },
      });
      if (!result.answer.trim()) throw Error("未收到回答");
      session.save(result.sessionId ?? sessionId);
      return result.answer;
    };
    try {
      return await invoke(session.id);
    } catch (error) {
      if (
        usedTool ||
        signal.aborted ||
        !(error instanceof Error) ||
        error.name === "AbortError" ||
        !session.id ||
        !this.opts.isSessionUnavailable?.(bot, error.message)
      )
        throw error;
      session.clear();
      return await invoke();
    } finally {
      task.executionMs = Date.now() - started;
    }
  }

  private async answer(
    task: Task,
    role: LarkBotConfig,
    bot: LarkDocBot,
    context: CommentContext,
    signal: AbortSignal,
    self?: string,
  ) {
    const comment = task.comment;

    const command = await this.documents.command(
      task,
      bot,
      role,
      context.latestText,
      signal,
    );
    if (command !== undefined) return command;
    signal.throwIfAborted();
    const readOnly =
      role.editMode === "suggest" || !requestsEdit(context.latestText);
    const document = await bot
      .getDocumentSnapshot(comment.fileToken, comment.fileType, !readOnly, {
        quote: context.quote,
        contentAnchorId: context.contentAnchorId,
      })
      .catch(
        (): DocumentSnapshot => ({
          fileType: comment.fileType,
          fileToken: comment.fileToken,
          url: "",
          readStatus: "unavailable",
        }),
      );
    signal.throwIfAborted();
    const passage = selectPassage(document, context);
    if (passage.clarification) return passage.clarification;
    // 使用相同的块范围构造提示词并验证返回的修改计划。
    const scoped = {
      ...document,
      blocks:
        readOnly || passage.commentOnly
          ? []
          : selectionBlocks(document, context),
    };
    const assistant: LarkBotConfig = passage.commentOnly
      ? {
          ...role,
          editMode: "suggest",
          session: { scope: "none", ttlHours: 1, maxTurns: 1 },
        }
      : readOnly
        ? { ...role, editMode: "suggest" }
        : role;
    const prompt = buildCommentPrompt({
      botConfig: assistant,
      comment,
      context,
      document: scoped,
      passage,
      selfOpenId: self,
    });
    const text = await this.ask(task, assistant, scoped, prompt, signal);
    return this.documents.handle(
      task,
      bot,
      assistant,
      scoped,
      text,
      signal,
      passage,
    );
  }

  async run(
    task: Task,
    role: LarkBotConfig,
    bot: LarkDocBot,
    signal: AbortSignal,
    self?: string,
  ) {
    const store = this.opts.stateStore;
    let typing: IncomingDocComment | undefined;
    try {
      signal.throwIfAborted();
      if (task.phase === "RUNNING") {
        store.save(task, "MANUAL_REVIEW", "execution_interrupted");
        return;
      }
      if (task.phase === "VERIFY_REQUIRED")
        await this.documents.verify(task, bot);
      if (task.phase === "MANUAL_REVIEW") return;
      if (task.phase === "DOCUMENT_UPDATED")
        this.replies.prepare(task, task.answer!);
      if (task.phase === "QUEUED") {
        const context = await readTrigger(bot, task.comment, signal, self);
        signal.throwIfAborted();
        if (typeof context === "string") {
          this.replies.prepare(task, context);
        } else {
          const target = { ...task.comment, replyId: context.target.replyId };
          if (
            target.replyId &&
            (await bot.setCommentWorking(target, true).then(
              () => true,
              () => false,
            ))
          )
            typing = target;
          signal.throwIfAborted();
          const answer = await this.answer(
            task,
            role,
            bot,
            context,
            signal,
            self,
          );
          if (task.error === "write_unverified") return;
          this.replies.prepare(task, answer);
        }
      }
      await this.replies.deliver(task, bot, signal);
    } catch (error) {
      const phase = task.phase;
      if (phase === "RUNNING")
        store.save(
          task,
          "MANUAL_REVIEW",
          signal.aborted ? "execution_cancelled" : "execution_failed",
        );
      else if (phase === "QUEUED")
        store.save(task, "RETRYABLE", "context_failed");
      console.error(
        JSON.stringify({
          taskId: task.id,
          phase,
          message: (error as Error).message,
        }),
      );
    } finally {
      if (typing)
        await bot
          .setCommentWorking(typing, false)
          .catch(() => console.warn("[Typing] 清理失败", task.id));
      console.log(
        JSON.stringify({
          taskId: task.id,
          bot: role.id,
          phase: task.phase,
          error: task.error,
          attempts: task.attempts,
          retries: task.retries ?? 0,
          queueMs: task.queueMs,
          executionMs: task.executionMs,
          replyMs: task.replyMs,
        }),
      );
    }
  }
}
