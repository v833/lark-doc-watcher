import { it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateStore } from "./state-store.js";
import { LarkCommentHandler, type CommentExecutor } from "./comment-handler.js";
import { SessionManager } from "./session-manager.js";
import { BotManager } from "./bot-manager.js";
import {
  ReplyRejected,
  type LarkDocBot,
  type IncomingDocComment,
} from "../lark/types.js";
import type { LarkWatcherConfig, LarkBotConfig } from "../config.js";

const event: IncomingDocComment = {
  eventId: "e",
  commentId: "c",
  replyId: "r",
  senderOpenId: "u",
  senderUnionId: "",
  fileToken: "doc",
  fileType: "docx",
  mentionedBot: true,
};
const role: LarkBotConfig = {
  id: "pm",
  appId: "pm",
  appSecret: "secret",
  name: "PM",
  larkProfile: "pm",
  engine: "claude",
  cwd: ".",
  role: "product",
};
const dbs: StateStore[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
function setup() {
  const db = new StateStore(":memory:");
  dbs.push(db);
  const config: LarkWatcherConfig = {
    statePath: ":memory:",
    bots: [role],
    cli: { engine: "claude", timeoutMs: 5000, cwd: "." },
    reuseSession: true,
    allowedFileTokens: [],
    fileTypes: ["docx"],
  };
  const data = {
    instruction: "简化",
    text: "原文",
    revision: 1,
    reads: 0,
    calls: 0,
    writes: 0,
    replies: [] as string[],
    reactions: [] as string[],
  };
  const bot: LarkDocBot = {
    appId: "pm",
    close() {},
    getConnectionState: () => "connected",
    getIdentity: async () => ({ openId: "self", name: "PM" }),
    async getCommentContext(c) {
      data.reads++;
      return {
        commentId: c.commentId,
        isWhole: true,
        latestText: data.instruction,
        replies: [{ replyId: "r", text: data.instruction }],
      };
    },
    async getDocumentSnapshot(fileToken, fileType) {
      return {
        fileToken,
        fileType,
        url: "",
        rawContent: data.text,
        blocks: [{ id: "b", text: data.text }],
        revision: data.revision,
      };
    },
    async setCommentWorking(c) {
      data.reactions.push(c.replyId);
    },
    async applyChanges(_, plan) {
      data.writes++;
      data.text = plan.edits[0]!.after;
      return ++data.revision;
    },
    async replyToComment() {
      throw Error("must use sendChunk");
    },
    async sendChunk(_, text) {
      data.replies.push(text);
      return "accepted";
    },
  };
  const edits = [{ blockId: "b", before: "原文", after: "新文" }];
  const agent: CommentExecutor = async () => {
    data.calls++;
    return { answer: JSON.stringify({ answer: "修改建议", edits }) };
  };
  const handler = (executeAgent: CommentExecutor = agent) =>
    new LarkCommentHandler({ config, stateStore: db, executeAgent });
  return { db, config, bot, data, handler, agent, edits };
}

it("提问仅附加经原文校验的引用，错误引用不会发送或写入", async () => {
  const { bot, data, handler, edits } = setup();
  data.text = "申请通过后，权限在下一个工作日生效。";
  data.instruction = "今天通过，今天能用吗？";
  const outputs = [
    { answer: "不能。", source: "权限在下一个工作日生效。" },
    { answer: "随时都能用", source: "当天立即生效" },
    { answer: "建议调整", edits: [{ ...edits[0], before: data.text }] },
  ];
  const modes: string[] = [];
  const h = handler(async (req) => {
    modes.push(req.botConfig.editMode ?? "");
    return { answer: JSON.stringify(outputs.shift()) };
  });
  for (const eventId of ["a", "b", "c"])
    await h.schedule(role, bot, { ...event, eventId });
  assert.deepEqual(modes, ["suggest", "suggest", "suggest"]);
  assert.equal(data.replies[0], "不能。\n\n原文「权限在下一个工作日生效。」");
  assert.match(data.replies[1]!, /核实/);
  assert.doesNotMatch(data.replies[1]!, /随时|立即/);
  assert.equal(data.writes, 0);
});
it("相同划词只向模型开放命中锚点的块，拒绝替换另一段", async () => {
  const { bot, data, handler } = setup();
  const blocks = [
    { id: "a", text: "试用权限当天生效" },
    { id: "b", text: "正式权限次日生效" },
  ];
  bot.getDocumentSnapshot = async (fileToken, fileType) => ({
    fileToken,
    fileType,
    url: "",
    rawContent: blocks.map((b) => b.text).join("\n"),
    revision: 1,
    blocks,
  });
  bot.getCommentContext = async () => ({
    commentId: "c",
    isWhole: false,
    quote: "权限",
    contentAnchorId: "b",
    latestText: "简化",
    replies: [{ replyId: "r", text: "简化" }],
  });
  let prompt = "";
  await handler(async (req) => {
    prompt = req.prompt;
    return {
      answer: JSON.stringify({
        answer: "简化",
        edits: [{ blockId: "a", before: blocks[0]!.text, after: "试用" }],
      }),
    };
  }).schedule(role, bot, event);
  assert.match(prompt, /正式权限次日生效/);
  assert.doesNotMatch(prompt, /试用权限当天生效/);
  assert.equal(data.writes, 0);
  assert.match(data.replies[0]!, /未修改正文/);
});
it("同楼后续回复不能出现在先前事件的提示词中", async () => {
  const { bot, data, handler } = setup();
  bot.getCommentContext = async () => ({
    commentId: "c",
    isWhole: true,
    latestText: "旧楼层",
    replies: [
      { replyId: "old", text: "之前的提问" },
      { replyId: "r", text: "本次提问" },
      { replyId: "later", text: "后来又改变了主意" },
    ],
  });
  let prompt = "";
  await handler(async (req) => {
    prompt = req.prompt;
    return { answer: "回复" };
  }).schedule(role, bot, event);
  assert.match(prompt, /之前的提问/);
  assert.match(prompt, /本次提问/);
  assert.doesNotMatch(prompt, /改变了主意|旧楼层/);
  assert.deepEqual(data.replies, ["回复"]);
});
it("只有图片、提及或含糊的指代时直接澄清，不读取正文和调用模型", async () => {
  const { bot, data, handler } = setup();
  let snapshots = 0;
  bot.getDocumentSnapshot = async () => {
    snapshots++;
    throw Error("unexpected");
  };
  for (const [i, text] of [
    "@ou_bot",
    "@ou_bot",
    "@ou_bot 这个呢？",
  ].entries()) {
    bot.getCommentContext = async () => ({
      commentId: "c",
      isWhole: true,
      latestText: text,
      replies: [{ replyId: "r", text, imageList: i === 0 ? ["image1"] : [] }],
    });
    await handler().schedule(
      role,
      bot,
      { ...event, eventId: String(i) },
      "ou_bot",
    );
  }
  assert.match(data.replies[0]!, /图片/);
  assert.match(data.replies[1]!, /具体问题/);
  assert.match(data.replies[2]!, /哪段话/);
  assert.equal(snapshots, 0);
  assert.equal(data.calls, 0);
});
it("有划词时正文读取失败，仅使用评论作答，不续用旧会话或提交修改", async () => {
  const { data, handler, bot, db, edits } = setup();
  new SessionManager(db, true).open(role, event).save("old");
  bot.getDocumentSnapshot = async () => {
    throw Error("unavailable");
  };
  bot.getCommentContext = async () => ({
    commentId: "c",
    isWhole: false,
    quote: "原文",
    latestText: "简化",
    replies: [{ replyId: "r", text: "简化" }],
  });
  let resumed: string | undefined, mode: string | undefined;
  await handler(async (req) => {
    resumed = req.sessionId;
    mode = req.botConfig.editMode;
    return { answer: JSON.stringify({ answer: "建议稿", edits }) };
  }).schedule(role, bot, event);
  assert.equal(resumed, undefined);
  assert.equal(mode, "suggest");
  assert.equal(data.writes, 0);
  assert.match(data.replies[0]!, /没能读到文档正文/);
  assert.match(data.replies[0]!, /建议稿/);
});
it("读取失败、空正文与划词歧义使用不同提示，均不触发写入", async () => {
  const { bot, data, handler } = setup();
  for (const [i, kind] of ["offline", "empty", "duplicate"].entries()) {
    bot.getDocumentSnapshot = async (fileToken, fileType) => {
      if (kind === "offline") throw Error("offline");
      if (kind === "empty")
        return { fileToken, fileType, url: "", readStatus: "empty" };
      return { fileToken, fileType, url: "", rawContent: "原文1\n原文2" };
    };
    if (kind === "duplicate")
      bot.getCommentContext = async () => ({
        commentId: "c",
        isWhole: false,
        quote: "原文",
        latestText: "简化",
        replies: [{ replyId: "r", text: "简化" }],
      });
    await handler().schedule(role, bot, { ...event, eventId: String(i) });
  }
  assert.match(data.replies[0]!, /没能读到/);
  assert.match(data.replies[1]!, /没有可读取的文字/);
  assert.match(data.replies[2]!, /多处/);
  assert.equal(data.calls, 0);
  assert.equal(data.writes, 0);
});

it("document committed, second reply rejected, startup restores only the missing part", async () => {
  const { data, db, handler, bot, edits } = setup();
  const send = bot.sendChunk!;
  bot.sendChunk = async (c, text) => {
    if (text.startsWith("[2/2]")) throw new ReplyRejected("no");
    return send(c, text);
  };
  await handler(async () => {
    data.calls++;
    return { answer: JSON.stringify({ edits, answer: "改".repeat(1200) }) };
  }).schedule(role, bot, event);
  assert.equal(db.find("pm:e")?.phase, "REPLY_FAILED");
  bot.sendChunk = send;
  await handler().recover(role, bot);
  await handler().schedule(role, bot, event);
  assert.equal(db.find("pm:e")?.phase, "COMPLETED");
  assert.deepEqual(
    data.replies.map((t) => t.slice(0, 5)),
    ["[1/2]", "[2/2]"],
  );
  assert.equal(data.writes, 1);
  assert.equal(data.calls, 1);
});
it("uncertain reply and write receipts are never replayed", async () => {
  for (const write of [true, false]) {
    const { data, db, handler, bot } = setup();
    if (write)
      bot.applyChanges = async () => {
        data.writes++;
        throw Error("timeout");
      };
    else
      bot.sendChunk = async () => {
        data.replies.push("sent");
        throw Error("timeout");
      };
    await handler().schedule(role, bot, event);
    await handler().recover(role, bot);
    assert.equal(db.find("pm:e")?.phase, "MANUAL_REVIEW");
    assert.equal(data.calls, 1);
    assert.equal(data.writes, 1);
    assert.equal(data.replies.length, write ? 0 : 1);
  }
});
it("recovers queued and verify_required tasks without replaying confirmed writes", async () => {
  const { db, data, bot, handler, edits } = setup();
  const task = db.receive("pm:e", role, event);
  task.answer = "已处理";
  task.plan = { revision: 1, edits };
  db.change(task, "VERIFY_REQUIRED");
  data.text = "新文";
  data.revision = 2;
  await handler().recover(role, bot);
  assert.deepEqual(data.replies, ["已处理"]);
  assert.equal(data.calls, 0);
  assert.equal(data.writes, 0);
  db.receive("pm:2", role, { ...event, eventId: "2" });
  await handler().recover(role, bot);
  assert.equal(data.calls, 1);
});
it("revision conflict blocks stale writes", async () => {
  const { data, handler, bot, agent } = setup();
  await handler((req) => {
    data.revision++;
    return agent(req);
  }).schedule(role, bot, event);
  assert.equal(data.writes, 0);
  assert.match(data.replies[0]!, /已变化/);
});
it("preview, same author confirmation and undo use one AI result", async () => {
  const { data, handler, bot, db } = setup();
  const h = handler();
  const approval = { ...role, editMode: "approval" as const };
  await h.schedule(approval, bot, event);
  assert.equal(data.writes, 0);
  data.instruction = "确认 " + db.find("pm:e")!.id;
  await h.schedule(approval, bot, {
    ...event,
    eventId: "other",
    senderOpenId: "u2",
  });
  assert.equal(data.writes, 0);
  await h.schedule(approval, bot, { ...event, eventId: "2" });
  assert.equal(data.text, "新文");
  data.instruction = "撤销 " + db.find("pm:2")!.id;
  await h.schedule(approval, bot, { ...event, eventId: "3" });
  assert.equal(data.text, "原文");
  assert.equal(data.calls, 1);
});
it("missing reply never starts AI, root reuses its reply id for Typing", async () => {
  const { data, handler, bot } = setup();
  await handler().schedule(role, bot, { ...event, replyId: "missing" });
  assert.equal(data.calls, 0);
  assert.equal(data.reads, 3);
  await handler().schedule(role, bot, {
    ...event,
    replyId: "",
    eventId: "root",
  });
  assert.equal(data.reads, 4);
  assert.deepEqual(data.reactions, ["r", "r"]);
});
it("reply retries are bounded, an existing plan is never re-executed", async () => {
  const { handler, bot, data, db } = setup();
  let sends = 0;
  bot.sendChunk = async () => {
    sends++;
    throw new ReplyRejected("no");
  };
  const h = handler();
  for (let i = 0; i < 7; i++) await h.schedule(role, bot, event);
  assert.equal(sends, 4);
  assert.equal(data.calls, 1);
  assert.equal(data.writes, 1);
  assert.equal(db.find("pm:e")?.error, "reply_retry_limit");
});
it("session error after a tool event does not replay AI", async () => {
  const { bot, db, config } = setup();
  let calls = 0;
  new SessionManager(db, true).open(role, event).save("session");
  const h = new LarkCommentHandler({
    config,
    stateStore: db,
    isSessionUnavailable: () => true,
    executeAgent: async (req) => {
      calls++;
      req.onTool?.();
      throw Error("session not found");
    },
  });
  await h.schedule(role, bot, event);
  assert.equal(calls, 1);
  assert.equal(db.find("pm:e")?.phase, "MANUAL_REVIEW");
});
it("a version-only conflict requires a fresh approval before writing", async () => {
  const { db, data, handler, bot } = setup();
  const h = handler();
  const r = { ...role, editMode: "approval" as const };
  await h.schedule(r, bot, event);
  data.revision = 5;
  data.instruction = "确认 " + db.find("pm:e")!.id;
  await h.schedule(r, bot, { ...event, eventId: "2" });
  assert.equal(db.find("pm:2")?.preview?.revision, 5);
  assert.equal(data.writes, 0);
  data.instruction = "确认 " + db.find("pm:2")!.id;
  await h.schedule(r, bot, { ...event, eventId: "3" });
  assert.equal(data.writes, 1);
  assert.equal(data.text, "新文");
});
it("different files obey global and per-role limits", async () => {
  const { config, handler, bot } = setup();
  config.scheduler = { maxConcurrency: 2, maxConcurrencyPerBot: 1 };
  let peak = 0;
  const busy = new Set<string>();
  let overlap = false;
  const h = handler(async ({ botConfig: { id } }) => {
    if (busy.has(id)) overlap = true;
    busy.add(id);
    peak = Math.max(busy.size, peak);
    await sleep(12);
    busy.delete(id);
    return { answer: "ok" };
  });
  await Promise.all(
    ["pm", "pm", "qa", "dev", "qa"].map((id, i) =>
      h.schedule({ ...role, id }, bot, {
        ...event,
        eventId: String(i),
        fileToken: String(i),
      }),
    ),
  );
  assert.equal(peak, 2);
  assert.equal(overlap, false);
});
it("stop and timeout release waiting jobs before any context calls", async () => {
  for (const timeout of [true, false]) {
    const { config, handler, bot, data, db } = setup();
    config.scheduler = { queueTimeoutMs: timeout ? 15 : 5000 };
    let onStart!: () => void;
    const started = new Promise<void>((resolve) => {
      onStart = resolve;
    });
    const h = handler(async ({ signal }) => {
      onStart();
      await sleep(5000, undefined, { signal });
      return { answer: "late" };
    });
    const running = h.schedule(role, bot, event);
    await started;
    const queued = h.schedule(role, bot, { ...event, eventId: "2" });
    if (timeout) await queued;
    await h.stop();
    await Promise.all([running, queued]);
    assert.equal(data.reads, 1);
    assert.deepEqual(h.status(), { running: 0, queued: 0 });
    assert.equal(db.find("pm:2")?.phase, "RETRYABLE");
    assert.equal(h.schedule(role, bot, event), undefined);
  }
});
it("engine, user, thread, turn limit and disabled sessions are isolated", () => {
  const { db } = setup();
  const manager = new SessionManager(db, true);
  for (const engine of ["claude", "codex", "pi", "agy"] as const) {
    const s = manager.open({ ...role, engine }, event);
    assert.equal(s.id, undefined);
    s.save(engine);
  }
  assert.equal(manager.open(role, event).id, "claude");
  for (const scope of ["thread", "user-document"] as const) {
    const r = { ...role, session: { scope, ttlHours: 1, maxTurns: 2 } };
    manager.open(r, event).save("same");
    assert.equal(
      manager.open(r, { ...event, commentId: "other", senderOpenId: "other" })
        .id,
      undefined,
    );
    assert.equal(manager.open(r, event).id, "same");
  }
  for (const scope of ["thread", "user-document", "none"] as const) {
    const r = { ...role, session: { scope, ttlHours: 1, maxTurns: 1 } };
    manager.open(r, event).save("s");
    assert.equal(manager.open(r, event).id, undefined);
  }
});
it("只回复模式仅续聊本楼，不采纳引擎返回的写入计划", async () => {
  const { config, data, handler, bot, edits, db } = setup();
  const assistant: LarkBotConfig = {
    ...role,
    editMode: "suggest",
    session: { scope: "thread", ttlHours: 72, maxTurns: 30 },
  };
  config.bots = [assistant, { ...role, id: "other" }];
  const calls: Array<[string, string | undefined]> = [];
  const h = handler(async (req) => {
    calls.push([req.botConfig.id, req.sessionId]);
    return {
      answer: JSON.stringify({ answer: "可以改为新文", edits }),
      sessionId: "first",
    };
  });
  for (const [index, commentId] of ["c", "c", "other"].entries()) {
    data.instruction = ["帮我润色这句话", "再短一点", "解释这段话"][index]!;
    await h.schedule(assistant, bot, {
      ...event,
      eventId: String(index),
      commentId,
    });
  }
  assert.deepEqual(calls, [
    ["pm", undefined],
    ["pm", "first"],
    ["pm", undefined],
  ]);
  assert.equal(data.writes, 0);
  assert.equal(data.replies.length, 3);
  assert.ok(data.replies.every((text) => text.includes("可以改为新文")));
  assert.deepEqual(db.pending(), []);
});
it("JSON migration is transactional, counted, backed up and quarantined", () => {
  const dir = mkdtempSync(join(tmpdir(), "migration-"));
  const path = join(dir, "state.json");
  try {
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        processedEvents: ["pm:e"],
        sessions: { "pm:doc": "legacy" },
      }),
    );
    for (let i = 0; i < 2; i++) {
      const db = new StateStore(path);
      try {
        assert.ok(db.hasProcessedEvent("pm:e"));
        assert.equal(db.session("legacy:pm:doc")?.id, "legacy");
        assert.equal(
          new SessionManager(db, true).open(role, event).id,
          undefined,
        );
      } finally {
        db.close();
      }
    }
    assert.equal(readdirSync(dir).filter((n) => n.endsWith(".bak")).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("one failed identity leaves the other bot online", async () => {
  const { bot, handler } = setup();
  const h = handler();
  const manager = new BotManager(h, (options) =>
    options.appId === "bad"
      ? {
          ...bot,
          getIdentity: async () => {
            throw Error("offline");
          },
        }
      : bot,
  );
  await manager.start([role, { ...role, id: "bad", appId: "bad" }]);
  try {
    assert.deepEqual(
      manager.status().map((b) => b.ready),
      [true, false],
    );
  } finally {
    await manager.stop();
  }
});
