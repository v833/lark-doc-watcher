/**
 * 飞书评论监听状态持久化（Zod 校验 + 原子临时文件 rename 落盘）：
 * 1. processedEvents：记录已处理评论事件键（有界滚动），防重复推送或重启重跑
 * 2. sessions：按 `${botId}:${fileToken}` 持久化 CLI 会话 ID，实现同文档同角色多轮续聊
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const MAX_REMEMBERED_EVENTS = 2_000;
/** markEventProcessed 淘汰最旧事件时的回调（供 handler 同步清理内存去重集合）。 */
export type EventEvictedListener = (eventKey: string) => void;

const WatcherStateSchema = z.object({
  version: z.literal(2),
  /** 已处理事件键列表（按插入顺序，用于幂等去重）。 */
  processedEvents: z.array(z.string()).default([]),
  /** `${botId}:${fileToken}` -> cliSessionId */
  sessions: z.record(z.string(), z.string()).default({}),
});

export type WatcherState = z.infer<typeof WatcherStateSchema>;

function sessionKey(botId: string, fileToken: string): string {
  return `${botId}:${fileToken}`;
}

export class StateStore {
  private state: WatcherState;
  private readonly eventSet: Set<string>;
  private readonly evictedListeners = new Set<EventEvictedListener>();

  constructor(private readonly filePath: string) {
    this.state = this.load();
    this.eventSet = new Set(this.state.processedEvents);
  }

  /** 订阅「最旧事件被淘汰」通知，返回取消订阅函数。 */
  onEventEvicted(listener: EventEvictedListener): () => void {
    this.evictedListeners.add(listener);
    return () => {
      this.evictedListeners.delete(listener);
    };
  }

  private load(): WatcherState {
    if (!existsSync(this.filePath)) {
      return { version: 2, processedEvents: [], sessions: {} };
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8"));
      return WatcherStateSchema.parse(raw);
    } catch (error) {
      console.warn(
        `[状态] 读取状态文件失败，将从空状态初始化 (${this.filePath}):`,
        (error as Error).message,
      );
      return { version: 2, processedEvents: [], sessions: {} };
    }
  }

  hasProcessedEvent(eventKey: string): boolean {
    return this.eventSet.has(eventKey);
  }

  markEventProcessed(eventKey: string): void {
    if (this.eventSet.has(eventKey)) return;
    this.eventSet.add(eventKey);
    this.state.processedEvents.push(eventKey);
    while (this.state.processedEvents.length > MAX_REMEMBERED_EVENTS) {
      const oldest = this.state.processedEvents.shift();
      if (oldest) {
        this.eventSet.delete(oldest);
        for (const listener of this.evictedListeners) {
          listener(oldest);
        }
      }
    }
    this.save();
  }

  getSessionId(botId: string, fileToken: string): string | undefined {
    return this.state.sessions[sessionKey(botId, fileToken)];
  }

  setSessionId(botId: string, fileToken: string, sessionId: string): void {
    const key = sessionKey(botId, fileToken);
    if (this.state.sessions[key] === sessionId) return;
    this.state.sessions[key] = sessionId;
    this.save();
  }

  clearSessionId(botId: string, fileToken: string): void {
    const key = sessionKey(botId, fileToken);
    if (!(key in this.state.sessions)) return;
    delete this.state.sessions[key];
    this.save();
  }

  /** 原子写盘（tmp + rename），避免中途崩溃留下半截 JSON。 */
  save(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, JSON.stringify(this.state, null, 2), "utf-8");
      renameSync(tempPath, this.filePath);
    } catch (error) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // 清理失败不覆盖原始错误。
      }
      throw new Error(
        `保存状态文件失败 (${this.filePath}): ${(error as Error).message}`,
        { cause: error },
      );
    }
  }
}
