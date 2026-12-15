/**
 * 飞书云文档评论核心编排器（参照 agent-os src/plugins/product-comments.ts）：
 * - 实时消费飞书长连接 `drive.notice.comment_add_v1` 事件
 * - 严格过滤 mentionedBot / fileTypes / allowedFileTokens 并持久化去重
 * - 同 `(botId, fileToken)` 串行排队，避免并发改同一篇文档冲突
 * - 全生命周期反馈：挂 Typing 表情 → 读评论与文档上下文 → 调度角色 CLI（带续聊与失效重开）→ 回复评论 → 摘 Typing 表情
 */
import type { LarkBotConfig, LarkWatcherConfig } from "../config.js";
import type { CliRunResult } from "../cli/types.js";
import type {
  CommentContext,
  DocumentSnapshot,
  IncomingDocComment,
  LarkDocBot,
} from "../lark/types.js";
import { buildCommentPrompt } from "./prompt-builder.js";
import { StateStore } from "./state-store.js";

const COMMENT_FAILURE_MESSAGE =
  "这条评论处理失败了，请稍后重试或检查终端日志。";

export interface CommentExecutionRequest {
  botConfig: LarkBotConfig;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  sessionId?: string;
  signal?: AbortSignal;
  comment: IncomingDocComment;
  document: DocumentSnapshot;
}

export type CommentExecutor = (
  request: CommentExecutionRequest,
) => Promise<CliRunResult>;

export interface CommentHandlerOptions {
  config: LarkWatcherConfig;
  stateStore: StateStore;
  executeAgent: CommentExecutor;
  isSessionUnavailable?: (botConfig: LarkBotConfig, message: string) => boolean;
}

export function buildCommentEventKey(comment: IncomingDocComment): string {
  if (comment.eventId.trim()) return comment.eventId.trim();
  return [comment.fileToken, comment.commentId, comment.replyId].join(":");
}

function previewText(text: string, maxLen = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof Error &&
      (error.name === "AbortError" || /已取消/.test(error.message)))
  );
}

export class LarkCommentHandler {
  private readonly config: LarkWatcherConfig;
  private readonly stateStore: StateStore;
  private readonly executeAgent: CommentExecutor;
  private readonly isSessionUnavailable?: (
    botConfig: LarkBotConfig,
    message: string,
  ) => boolean;

  /** `${botId}:${fileToken}` -> 串行任务队列尾，保证同文档同角色不并发冲突。 */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly inMemorySeen = new Set<string>();
  /** 所有已入队但尚未结束的任务（含失败），用于优雅退出时等待在途任务收尾。 */
  private readonly inFlight = new Set<Promise<void>>();
  private readonly abortController = new AbortController();

  constructor(options: CommentHandlerOptions) {
    this.config = options.config;
    this.stateStore = options.stateStore;
    this.executeAgent = options.executeAgent;
    this.isSessionUnavailable = options.isSessionUnavailable;
    // StateStore 淘汰最旧事件时同步清理内存去重集合，避免无界增长。
    this.stateStore.onEventEvicted((eventKey) => {
      this.inMemorySeen.delete(eventKey);
    });
  }

  /** 取消所有在途任务并等待它们收尾（摘表情、退出），用于进程优雅退出。 */
  async stop(graceMs = 5_000): Promise<void> {
    this.abortController.abort();
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs);
      timer.unref();
    });
    try {
      await Promise.race([Promise.allSettled([...this.inFlight]), grace]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 接收飞书评论事件并入队；返回本次任务的完成 Promise（便于测试 await）。 */
  schedule(
    botConfig: LarkBotConfig,
    bot: LarkDocBot,
    comment: IncomingDocComment,
    selfOpenId?: string,
  ): Promise<void> | undefined {
    if (!comment.mentionedBot) return undefined;
    // 防自回复循环：忽略机器人自己发出的评论事件。
    if (selfOpenId && comment.senderOpenId === selfOpenId) return undefined;
    if (!this.config.fileTypes.includes(comment.fileType)) return undefined;
    if (
      this.config.allowedFileTokens.length > 0 &&
      !this.config.allowedFileTokens.includes(comment.fileToken)
    ) {
      return undefined;
    }

    const eventKey = `${botConfig.id}:${buildCommentEventKey(comment)}`;
    if (
      this.inMemorySeen.has(eventKey) ||
      this.stateStore.hasProcessedEvent(eventKey)
    ) {
      return undefined;
    }
    this.inMemorySeen.add(eventKey);

    console.log(
      `[收到评论] bot=${botConfig.name}(${botConfig.id}) file=${comment.fileToken} (${comment.fileType}) comment=${comment.commentId}`,
    );

    const queueKey = `${botConfig.id}:${comment.fileToken}`;
    const workingReaction = bot
      .setCommentWorking(comment, true)
      .then(() => true)
      .catch((error) => {
        console.warn(
          `[评论] 添加 Typing 表情失败（继续执行）: ${(error as Error).message}`,
        );
        return false;
      });

    const previous = this.queues.get(queueKey) ?? Promise.resolve();
    const queued = Promise.all([
      previous.catch(() => undefined),
      workingReaction,
    ]).then(async ([, reactionAdded]) => {
      const startedAt = Date.now();
      try {
        const answer = await this.processComment(
          botConfig,
          bot,
          comment,
          selfOpenId,
        );
        if (this.abortController.signal.aborted) {
          // 进程退出中：不再发起新的飞书 API 调用。
          return;
        }
        await bot.replyToComment(
          comment,
          answer.trim() || "已按评论完成处理，请复查文档。",
        );
        this.stateStore.markEventProcessed(eventKey);
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(
          `[完成] bot=${botConfig.name} 已回复评论 comment=${comment.commentId} 耗时=${elapsedSec}s`,
        );
      } catch (error) {
        if (isAbortError(error, this.abortController.signal)) {
          console.warn(
            `[取消] bot=${botConfig.name} comment=${comment.commentId} 任务已中止，跳过失败回复`,
          );
          return;
        }
        console.error(
          `[失败] bot=${botConfig.name} comment=${comment.commentId}:`,
          (error as Error).message,
        );
        // 回复失败提示期间若进程开始退出，同样不再发起飞书 API 调用。
        if (this.abortController.signal.aborted) return;
        await bot
          .replyToComment(comment, COMMENT_FAILURE_MESSAGE)
          .catch((replyError) => {
            console.error(
              `[失败] 错误提示回复评论也失败: ${(replyError as Error).message}`,
            );
          });
      } finally {
        if (reactionAdded) {
          await bot.setCommentWorking(comment, false).catch((error) => {
            console.warn(
              `[评论] 移除 Typing 表情失败: ${(error as Error).message}`,
            );
          });
        }
      }
    });

    this.queues.set(queueKey, queued);
    this.inFlight.add(queued);
    void queued.finally(() => {
      this.inFlight.delete(queued);
      if (this.queues.get(queueKey) === queued) {
        this.queues.delete(queueKey);
      }
    });

    return queued;
  }

  private async processComment(
    botConfig: LarkBotConfig,
    bot: LarkDocBot,
    comment: IncomingDocComment,
    selfOpenId?: string,
  ): Promise<string> {
    let context: CommentContext | undefined;
    try {
      context = await bot.getCommentContext(comment);
      if (context.latestText) {
        console.log(
          `  [内容] bot=${botConfig.name} 指令="${previewText(context.latestText)}"${context.quote ? ` 划词="${previewText(context.quote, 40)}"` : ""}`,
        );
      }
    } catch (error) {
      console.warn(
        `[评论] 预先读取评论正文失败，将交由 AI 通过 lark-cli 读取: ${(error as Error).message}`,
      );
    }

    const document = await bot.getDocumentSnapshot(
      comment.fileToken,
      comment.fileType,
    );

    const prompt = buildCommentPrompt({
      botConfig,
      comment,
      context,
      document,
      ...(selfOpenId ? { selfOpenId } : {}),
    });

    // Pi 使用独立的会话键，切换引擎时不把其他 CLI 的 ID 当作 Pi 会话路径或前缀。
    const sessionBotId = botConfig.engine === "pi" ? `pi:${botConfig.id}` : botConfig.id;
    const savedSessionId = this.config.reuseSession
      ? this.stateStore.getSessionId(sessionBotId, comment.fileToken)
      : undefined;

    const invoke = (sessionId?: string) =>
      this.executeAgent({
        botConfig,
        prompt,
        cwd: botConfig.cwd,
        timeoutMs: this.config.cli.timeoutMs,
        ...(sessionId ? { sessionId } : {}),
        signal: this.abortController.signal,
        comment,
        document,
      });

    try {
      const result = await invoke(savedSessionId);
      if (this.config.reuseSession && result.sessionId) {
        this.stateStore.setSessionId(
          sessionBotId,
          comment.fileToken,
          result.sessionId,
        );
      }
      return result.answer;
    } catch (error) {
      const message = (error as Error).message;
      if (
        savedSessionId &&
        this.isSessionUnavailable?.(botConfig, message)
      ) {
        console.warn(
          `[会话] bot=${botConfig.name} 在文档 ${comment.fileToken} 的旧会话已失效，清理后重建`,
        );
        this.stateStore.clearSessionId(sessionBotId, comment.fileToken);
        const retryResult = await invoke(undefined);
        if (this.config.reuseSession && retryResult.sessionId) {
          this.stateStore.setSessionId(
            sessionBotId,
            comment.fileToken,
            retryResult.sessionId,
          );
        }
        return retryResult.answer;
      }
      throw error;
    }
  }
}
