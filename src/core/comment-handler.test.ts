import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { LarkBotConfig, LarkWatcherConfig } from "../config.js";
import {
  ReplyRejected,
  type IncomingDocComment,
  type LarkDocBot,
} from "../lark/types.js";
import {
  LarkCommentHandler,
  type CommentExecutionRequest,
} from "./comment-handler.js";
import { StateStore as Database } from "./state-store.js";
import { sessionKey } from "./session-manager.js";
const stores: Database[] = [];
class StateStore extends Database {
  constructor(path: string, capacity?: number) {
    super(path, capacity);
    stores.push(this);
  }
}

const tempDirs: string[] = [];

function createTempStatePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-handler-test-"));
  tempDirs.push(dir);
  return join(dir, "state.json");
}

afterEach(() => {
  for (const db of stores.splice(0)) db.close();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class FakeLarkBot implements LarkDocBot {
  readonly appId = "cli_test";
  workingCalls: boolean[] = [];
  replies: Array<{ commentId: string; text: string }> = [];

  getConnectionState() {
    return "connected" as const;
  }

  async getIdentity() {
    return { openId: "ou_bot", name: "CEO 助理" };
  }

  async getCommentContext(comment: IncomingDocComment) {
    return {
      commentId: comment.commentId,
      isWhole: false,
      contentAnchorId: "doxcnAnchor999",
      quote: "原段落文字很长很啰嗦",
      replies: [
        {
          replyId: "r_prev",
          userId: "ou_bot",
          text: "上一轮我改过了第一段",
        },
        {
          replyId: comment.replyId,
          userId: "ou_user",
          text: "@CEO 简化",
          imageList: ["img_123"],
        },
      ],
      latestText: "@CEO 简化",
    };
  }

  async getDocumentSnapshot(
    fileToken: string,
    fileType: IncomingDocComment["fileType"],
  ) {
    return {
      fileToken,
      fileType,
      title: "架构方案",
      url: `https://feishu.cn/docx/${fileToken}`,
      rawContent: "架构方案全文内容\n原段落文字很长很啰嗦",
    };
  }

  async replyToComment(comment: IncomingDocComment, text: string) {
    this.replies.push({ commentId: comment.commentId, text });
  }

  async setCommentWorking(_comment: IncomingDocComment, active: boolean) {
    this.workingCalls.push(active);
  }

  close() {}
}

function makeBotConfig(): LarkBotConfig {
  return {
    id: "ceo-assistant",
    name: "CEO 助理",
    appId: "cli_test",
    appSecret: "sec_test",
    larkProfile: "ceo-assistant",
    engine: "claude",
    cwd: process.cwd(),
    role: "CEO 助理",
  };
}

function makeWatcherConfig(statePath: string): LarkWatcherConfig {
  return {
    statePath,
    fileTypes: ["docx", "doc"],
    reuseSession: true,
    allowedFileTokens: [],
    cli: {
      engine: "claude",
      cwd: process.cwd(),
      timeoutMs: 30_000,
    },
    bots: [makeBotConfig()],
  };
}

const event: IncomingDocComment = {
  eventId: "ev",
  fileToken: "doc",
  fileType: "docx",
  commentId: "c",
  replyId: "r",
  senderOpenId: "ou_user",
  senderUnionId: "",
  mentionedBot: true,
};

describe("LarkCommentHandler", () => {
  it("concurrent-document-write: two roles share the document lock", async () => {
    const statePath = createTempStatePath();
    const bot = new FakeLarkBot();
    let active = 0,
      peak = 0;
    const handler = new LarkCommentHandler({
      config: makeWatcherConfig(statePath),
      stateStore: new StateStore(statePath),
      executeAgent: async () => {
        peak = Math.max(++active, peak);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active--;
        return { answer: "ok" };
      },
    });
    await Promise.all(
      ["qa", "pm"].map((id) =>
        handler.schedule({ ...makeBotConfig(), id }, bot, event),
      ),
    );
    assert.equal(peak, 1);
    assert.equal(bot.replies.length, 2);
  });

  it("partial-reply-failure: restart only sends the remaining chunk", async () => {
    const statePath = createTempStatePath();
    const config = makeWatcherConfig(statePath);
    const bot = new FakeLarkBot();
    const sent: string[] = [];
    let runs = 0,
      fail = true;
    bot.replyToComment = async (_, text) => {
      if (fail && text.startsWith("[2/2]")) throw new ReplyRejected("rejected");
      sent.push(text);
    };
    for (const attempt of [1, 2]) {
      const stateStore = new StateStore(statePath);
      const handler = new LarkCommentHandler({
        config,
        stateStore,
        executeAgent: async () => {
          runs++;
          return { answer: "文".repeat(1200) };
        },
      });
      await handler.schedule(makeBotConfig(), bot, event);
      assert.equal(sent.length, attempt);
      assert.equal(runs, 1);
      fail = false;
    }
    assert.ok(sent[0]?.startsWith("[1/2]"));
    assert.ok(sent[1]?.startsWith("[2/2]"));
  });
  it("忽略未 @ 机器人评论；收到 @ 评论后挂/摘 Typing、回评论、去重并复用会话", async () => {
    const statePath = createTempStatePath();
    const botConfig = makeBotConfig();
    const bot = new FakeLarkBot();
    const calls: CommentExecutionRequest[] = [];

    const handler = new LarkCommentHandler({
      config: makeWatcherConfig(statePath),
      stateStore: new StateStore(statePath),
      executeAgent: async (req) => {
        calls.push(req);
        return {
          answer: "已将原段精简为 2 句话。",
          sessionId: req.sessionId ?? "sess_ceo_1",
        };
      },
    });

    const unmentioned: IncomingDocComment = {
      eventId: "ev_0",
      fileToken: "doc_1",
      fileType: "docx",
      commentId: "c0",
      replyId: "r0",
      senderOpenId: "ou_user",
      senderUnionId: "on_user",
      mentionedBot: false,
    };
    assert.equal(
      handler.schedule(botConfig, bot, unmentioned, "ou_bot"),
      undefined,
    );

    // 机器人自己发出的评论事件必须被跳过，防止自我循环。
    const selfComment: IncomingDocComment = {
      ...unmentioned,
      eventId: "ev_self",
      senderOpenId: "ou_bot",
      mentionedBot: true,
    };
    assert.equal(
      handler.schedule(botConfig, bot, selfComment, "ou_bot"),
      undefined,
    );

    const comment1: IncomingDocComment = {
      eventId: "ev_1",
      fileToken: "doc_1",
      fileType: "docx",
      commentId: "c1",
      replyId: "r1",
      senderOpenId: "ou_user",
      senderUnionId: "on_user",
      mentionedBot: true,
    };

    const task1 = handler.schedule(botConfig, bot, comment1, "ou_bot");
    assert.ok(task1);
    // 同一事件重复到达应被立即去重。
    assert.equal(
      handler.schedule(botConfig, bot, comment1, "ou_bot"),
      undefined,
    );
    await task1;

    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.prompt.includes("原段落文字很长很啰嗦"));
    assert.ok(calls[0]?.prompt.includes("doxcnAnchor999"));
    assert.ok(calls[0]?.prompt.includes("[你/机器人]"));
    assert.ok(calls[0]?.prompt.includes("[用户] [本次触发]"));
    assert.ok(calls[0]?.prompt.includes("img_123"));
    assert.match(calls[0]!.prompt, /只输出 JSON/);
    assert.doesNotMatch(calls[0]!.prompt, /docs \+update/);
    assert.deepEqual(bot.workingCalls, [true, false]);
    assert.equal(bot.replies[0]?.text, "已将原段精简为 2 句话。");

    // 重启恢复 StateStore 后：旧事件不重跑；同一文档新评论应自动复用 sess_ceo_1。
    const handler2 = new LarkCommentHandler({
      config: makeWatcherConfig(statePath),
      stateStore: new StateStore(statePath),
      executeAgent: async (req) => {
        calls.push(req);
        return { answer: "二次追问已处理", sessionId: req.sessionId };
      },
    });

    assert.equal(handler2.schedule(botConfig, bot, comment1), undefined);

    const comment2: IncomingDocComment = {
      ...comment1,
      eventId: "ev_2",
      commentId: "c2",
      replyId: "r2",
    };
    await handler2.schedule(botConfig, bot, comment2);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.sessionId, "sess_ceo_1");
  });

  it("切换到 Pi 不覆盖其他引擎的会话，同一文档的追评仅续用 Pi 会话", async () => {
    const statePath = createTempStatePath();
    const stateStore = new StateStore(statePath);
    const botConfig = makeBotConfig();
    botConfig.engine = "pi";
    const oldKey = sessionKey(makeBotConfig(), {
      ...event,
      fileToken: "doc_1",
    })!;
    stateStore.remember(oldKey, "old-session");
    const bot = new FakeLarkBot();
    const calls: CommentExecutionRequest[] = [];
    const handler = new LarkCommentHandler({
      config: makeWatcherConfig(statePath),
      stateStore,
      executeAgent: async (request) => {
        calls.push(request);
        return { answer: "已处理", sessionId: "pi-session" };
      },
    });
    for (const [index, fileToken] of ["doc_1", "doc_1", "doc_2"].entries()) {
      await handler.schedule(botConfig, bot, {
        eventId: `ev_${index}`,
        fileToken,
        fileType: "docx",
        commentId: "c1",
        replyId: "r1",
        senderOpenId: "ou_user",
        senderUnionId: "on_user",
        mentionedBot: true,
      });
    }
    assert.deepEqual(
      calls.map((c) => c.sessionId),
      [undefined, "pi-session", undefined],
    );
    assert.equal(stateStore.session(oldKey)?.id, "old-session");
    assert.match(calls[0]!.prompt, /edits/);
    assert.doesNotMatch(calls[0]!.prompt, /```bash|media-download/);
  });

  it("stop() 会中止在途任务、跳过失败回复，并仍移除 Typing 表情", async () => {
    const statePath = createTempStatePath();
    const botConfig = makeBotConfig();
    const bot = new FakeLarkBot();
    let releaseAgent!: () => void;
    const agentStarted = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });

    const handler = new LarkCommentHandler({
      config: makeWatcherConfig(statePath),
      stateStore: new StateStore(statePath),
      executeAgent: async (req) => {
        releaseAgent();
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener("abort", () =>
            reject(new Error("Claude Code 执行已取消")),
          );
        });
        return { answer: "unreachable" };
      },
    });

    const task = handler.schedule(botConfig, bot, {
      eventId: "ev_abort",
      fileToken: "doc_abort",
      fileType: "docx",
      commentId: "c_abort",
      replyId: "r_abort",
      senderOpenId: "ou_user",
      senderUnionId: "on_user",
      mentionedBot: true,
    });
    assert.ok(task);
    await agentStarted;
    await handler.stop();

    assert.deepEqual(bot.workingCalls, [true, false]);
    // 中止不应发送“处理失败”回复。
    assert.equal(bot.replies.length, 0);
  });

  it("StateStore 淘汰最旧事件后，内存去重集合同步释放该事件", async () => {
    const statePath = createTempStatePath();
    const botConfig = makeBotConfig();
    const bot = new FakeLarkBot();
    const store = new StateStore(statePath, 2);
    const handler = new LarkCommentHandler({
      config: makeWatcherConfig(statePath),
      stateStore: store,
      executeAgent: async () => ({ answer: "ok" }),
    });

    const comment: IncomingDocComment = {
      eventId: "ev_lru",
      fileToken: "doc_lru",
      fileType: "docx",
      commentId: "c_lru",
      replyId: "r_lru",
      senderOpenId: "ou_user",
      senderUnionId: "on_user",
      mentionedBot: true,
    };

    await handler.schedule(botConfig, bot, comment, "ou_bot");
    assert.equal(bot.replies.length, 1);

    for (let i = 0; i < 2; i += 1) {
      store.markEventProcessed(`other:ev_${i}`);
    }
    assert.equal(store.hasProcessedEvent(`${botConfig.id}:ev_lru`), false);

    // 若内存去重集合未同步清理，这里会返回 undefined；清理后应重新入队处理。
    const again = handler.schedule(botConfig, bot, comment, "ou_bot");
    assert.ok(again);
    await again;
    assert.equal(bot.replies.length, 2);
  });

  it("旧会话失效时自动清理重建，且失败时回复错误提示并移除 Typing", async () => {
    const statePath = createTempStatePath();
    const botConfig = makeBotConfig();
    const bot = new FakeLarkBot();
    const store = new StateStore(statePath);
    const key = sessionKey(botConfig, { ...event, fileToken: "doc_2" })!;
    store.remember(key, "expired_sess");

    const seen: Array<string | undefined> = [];
    const handler = new LarkCommentHandler({
      config: makeWatcherConfig(statePath),
      stateStore: store,
      isSessionUnavailable: (_cfg, msg) => msg.includes("session not found"),
      executeAgent: async (req) => {
        seen.push(req.sessionId);
        if (req.sessionId === "expired_sess") {
          throw new Error("session not found");
        }
        return { answer: "重建会话成功", sessionId: "fresh_sess" };
      },
    });

    await handler.schedule(botConfig, bot, {
      eventId: "ev_retry",
      fileToken: "doc_2",
      fileType: "docx",
      commentId: "c1",
      replyId: "r1",
      senderOpenId: "ou_user",
      senderUnionId: "on_user",
      mentionedBot: true,
    });

    assert.deepEqual(seen, ["expired_sess", undefined]);
    assert.equal(store.session(key)?.id, "fresh_sess");
    assert.equal(bot.replies[0]?.text, "重建会话成功");
    assert.deepEqual(bot.workingCalls, [true, false]);
  });
});
