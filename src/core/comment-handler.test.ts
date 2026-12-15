import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { LarkBotConfig, LarkWatcherConfig } from "../config.js";
import type { IncomingDocComment, LarkDocBot } from "../lark/types.js";
import {
  LarkCommentHandler,
  type CommentExecutionRequest,
} from "./comment-handler.js";
import { StateStore } from "./state-store.js";

const tempDirs: string[] = [];

function createTempStatePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-handler-test-"));
  tempDirs.push(dir);
  return join(dir, "state.json");
}

afterEach(() => {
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

  async getDocumentSnapshot(fileToken: string, fileType: IncomingDocComment["fileType"]) {
    return {
      fileToken,
      fileType,
      title: "架构方案",
      url: `https://feishu.cn/docx/${fileToken}`,
      rawContent: "架构方案全文内容",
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

describe("LarkCommentHandler", () => {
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
    assert.equal(handler.schedule(botConfig, bot, unmentioned, "ou_bot"), undefined);

    // 机器人自己发出的评论事件必须被跳过，防止自我循环。
    const selfComment: IncomingDocComment = {
      ...unmentioned,
      eventId: "ev_self",
      senderOpenId: "ou_bot",
      mentionedBot: true,
    };
    assert.equal(handler.schedule(botConfig, bot, selfComment, "ou_bot"), undefined);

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
    assert.equal(handler.schedule(botConfig, bot, comment1, "ou_bot"), undefined);
    await task1;

    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.prompt.includes("原段落文字很长很啰嗦"));
    assert.ok(calls[0]?.prompt.includes("doxcnAnchor999"));
    assert.ok(calls[0]?.prompt.includes("[你/机器人]"));
    assert.ok(calls[0]?.prompt.includes("[用户] [本次触发]"));
    assert.ok(calls[0]?.prompt.includes("img_123"));
    assert.ok(calls[0]?.prompt.includes("--profile ceo-assistant --as bot"));
    assert.ok(calls[0]?.prompt.includes("--command str_replace"));
    assert.ok(calls[0]?.prompt.includes("--command block_replace"));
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
    stateStore.setSessionId(botConfig.id, "doc_1", "old-session");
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
        eventId: `ev_${index}`, fileToken, fileType: "docx", commentId: "c1", replyId: "r1",
        senderOpenId: "ou_user", senderUnionId: "on_user", mentionedBot: true,
      });
    }
    assert.deepEqual(calls.map((c) => c.sessionId), [undefined, "pi-session", undefined]);
    assert.equal(stateStore.getSessionId(botConfig.id, "doc_1"), "old-session");
    assert.match(calls[0]!.prompt, /lark_doc/);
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
    const store = new StateStore(statePath);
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

    // 写入 2000 条其他事件，把 ceo-assistant:ev_lru 挤出有界去重窗口。
    for (let i = 0; i < 2_000; i += 1) {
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
    store.setSessionId(botConfig.id, "doc_2", "expired_sess");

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
    assert.equal(store.getSessionId(botConfig.id, "doc_2"), "fresh_sess");
    assert.equal(bot.replies[0]?.text, "重建会话成功");
    assert.deepEqual(bot.workingCalls, [true, false]);
  });
});
