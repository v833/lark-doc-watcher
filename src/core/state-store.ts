import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ChangePlan, IncomingDocComment } from "../lark/types.js";
import type { LarkBotConfig } from "../config.js";

export type Phase =
  | "RECEIVED"
  | "QUEUED"
  | "RUNNING"
  | "RETRYABLE"
  | "VERIFY_REQUIRED"
  | "MANUAL_REVIEW"
  | "DOCUMENT_UPDATED"
  | "REPLYING"
  | "REPLY_FAILED"
  | "COMPLETED";
export interface Task {
  id: string;
  key: string;
  botId: string;
  appId: string;
  comment: IncomingDocComment;
  phase: Phase;
  attempts: number;
  error?: string;
  answer?: string;
  plan?: ChangePlan;
  revision?: number;
  pendingChunk?: number;
  preview?: ChangePlan;
  consumedBy?: string;
  approvedFrom?: string;
  queueMs?: number;
  executionMs?: number;
  replyMs?: number;
  retries?: number;
  sourceId?: string;
}
export interface Chunk {
  idx: number;
  text: string;
  receipt: string | null;
}
const legacySchema = z.object({
  version: z.literal(2),
  processedEvents: z.array(z.string()),
  sessions: z.record(z.string(), z.string()),
});

/** 单进程单写者。未完成的任务不参加已完成事件的容量淘汰。 */
export class StateStore {
  private readonly db: DatabaseSync;
  constructor(
    file: string,
    private readonly capacity = 2000,
  ) {
    mkdirSync(dirname(file), { recursive: true });
    const legacy = file.endsWith(".json");
    this.db = new DatabaseSync(legacy ? file.slice(0, -5) + ".sqlite" : file);
    try {
      this.db
        .exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS events(key TEXT PRIMARY KEY, received INTEGER, completed INTEGER);
        CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,key TEXT UNIQUE REFERENCES events(key) ON DELETE CASCADE,bot TEXT,phase TEXT,updated INTEGER,detail TEXT);
        CREATE TABLE IF NOT EXISTS reply_chunks(task TEXT REFERENCES tasks(id) ON DELETE CASCADE,idx INTEGER,text TEXT,receipt TEXT,PRIMARY KEY(task,idx));
        CREATE TABLE IF NOT EXISTS sessions(key TEXT PRIMARY KEY,id TEXT,updated INTEGER,turns INTEGER);
        CREATE TABLE IF NOT EXISTS migrations(source TEXT PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS completed_events ON events(completed);
        CREATE INDEX IF NOT EXISTS task_bot ON tasks(bot,phase);`);
      if (
        legacy &&
        existsSync(file) &&
        !this.db.prepare("SELECT 1 FROM migrations").get()
      )
        this.migrate(file);
    } catch (error) {
      this.close();
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private migrate(file: string) {
    const old = legacySchema.parse(JSON.parse(readFileSync(file, "utf8")));
    copyFileSync(file, `${file}.${Date.now()}.bak`);
    this.transaction(() => {
      const now = Date.now();
      const insert = this.db.prepare("INSERT INTO events VALUES (?,?,?)");
      for (const key of old.processedEvents) insert.run(key, now, now);
      // 旧格式缺少可靠的引擎归属，保存供核对，不隐式复用。
      const sessions = Object.entries(old.sessions);
      for (const [key, id] of sessions)
        this.db
          .prepare("INSERT INTO sessions VALUES(?,?,?,0)")
          .run("legacy:" + key, id, now);
      if (
        this.db.prepare("SELECT count(*) n FROM events").get()?.n !==
          old.processedEvents.length ||
        this.db.prepare("SELECT count(*) n FROM sessions").get()?.n !==
          sessions.length
      )
        throw Error("旧状态数量不匹配，取消迁移");
      this.db.prepare("INSERT INTO migrations VALUES(?)").run(file);
    });
  }
  hasProcessedEvent(key: string) {
    return !!this.db
      .prepare("SELECT 1 FROM events WHERE key=? AND completed IS NOT NULL")
      .get(key);
  }
  private complete(key: string) {
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO events VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET completed=excluded.completed",
      )
      .run(key, now, now);
    this.db
      .prepare(
        "DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE completed IS NOT NULL ORDER BY completed DESC,rowid DESC LIMIT -1 OFFSET ?)",
      )
      .run(this.capacity);
  }
  markEventProcessed(key: string) {
    this.transaction(() => this.complete(key));
  }
  receive(key: string, bot: LarkBotConfig, comment: IncomingDocComment): Task {
    const task: Task = {
      id: randomUUID(),
      key,
      botId: bot.id,
      appId: bot.appId,
      comment,
      phase: "RECEIVED",
      attempts: 0,
    };
    this.transaction(() => {
      this.db
        .prepare("INSERT INTO events VALUES(?,?,NULL)")
        .run(key, Date.now());
      this.db
        .prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?)")
        .run(
          task.id,
          key,
          bot.id,
          task.phase,
          Date.now(),
          JSON.stringify(task),
        );
    });
    return task;
  }
  find(key: string): Task | undefined {
    const row = this.db
      .prepare("SELECT detail FROM tasks WHERE key=?")
      .get(key);
    return row ? JSON.parse(String(row.detail)) : undefined;
  }
  byId(id: string): Task | undefined {
    const row = this.db.prepare("SELECT detail FROM tasks WHERE id=?").get(id);
    return row ? JSON.parse(String(row.detail)) : undefined;
  }
  recoverable(bot: string): Task[] {
    return this.db
      .prepare(
        "SELECT detail FROM tasks WHERE bot=? AND phase NOT IN ('COMPLETED','MANUAL_REVIEW') ORDER BY rowid",
      )
      .all(bot)
      .map((r) => JSON.parse(String(r.detail)));
  }
  save(task: Task, phase: Phase, error?: string) {
    task.phase = phase;
    task.error = error;
    this.db
      .prepare("UPDATE tasks SET phase=?,updated=?,detail=? WHERE id=?")
      .run(phase, Date.now(), JSON.stringify(task), task.id);
  }
  finish(task: Task) {
    this.transaction(() => {
      this.save(task, "COMPLETED");
      this.complete(task.key);
    });
  }
  private consume(task: Task) {
    if (!task.sourceId) return;
    const source = this.byId(task.sourceId);
    if (!source || (source.consumedBy && source.consumedBy !== task.id))
      throw Error("预览或变更已失效");
    source.consumedBy = task.id;
    this.save(source, "COMPLETED");
    delete task.sourceId;
  }
  prepareReply(task: Task, answer: string, chunks: string[]) {
    this.transaction(() => {
      this.consume(task);
      task.answer = answer;
      chunks.forEach((text, idx) =>
        this.db
          .prepare("INSERT INTO reply_chunks VALUES(?,?,?,NULL)")
          .run(task.id, idx, text),
      );
      this.save(task, "REPLYING");
    });
  }
  remaining(id: string): Chunk[] {
    return this.db
      .prepare(
        "SELECT idx,text,receipt FROM reply_chunks WHERE task=? AND receipt IS NULL ORDER BY idx",
      )
      .all(id) as unknown as Chunk[];
  }
  confirm(task: Task, idx: number, receipt: string) {
    this.transaction(() => {
      this.db
        .prepare("UPDATE reply_chunks SET receipt=? WHERE task=? AND idx=?")
        .run(receipt, task.id, idx);
      delete task.pendingChunk;
      this.save(task, "REPLYING");
    });
  }
  change(
    task: Task,
    phase: "VERIFY_REQUIRED" | "DOCUMENT_UPDATED" | "MANUAL_REVIEW",
    error?: string,
  ) {
    this.transaction(() => {
      if (phase === "VERIFY_REQUIRED") this.consume(task);
      this.save(task, phase, error);
    });
  }
  session(key: string) {
    return this.db.prepare("SELECT * FROM sessions WHERE key=?").get(key) as
      | { id: string; updated: number; turns: number }
      | undefined;
  }
  remember(key: string, id: string) {
    this.db
      .prepare(
        "INSERT INTO sessions VALUES(?,?,?,1) ON CONFLICT(key) DO UPDATE SET id=excluded.id, updated=excluded.updated,turns=turns+1",
      )
      .run(key, id, Date.now());
  }
  forget(key: string) {
    this.db.prepare("DELETE FROM sessions WHERE key=?").run(key);
  }
  pending() {
    return this.db
      .prepare(
        `SELECT id,bot,phase,updated,json_extract(detail,'$.error') error
      FROM tasks WHERE phase <> 'COMPLETED' ORDER BY updated DESC`,
      )
      .all();
  }
}
export type TaskRepository = Pick<
  StateStore,
  Exclude<keyof StateStore, "close">
>;
