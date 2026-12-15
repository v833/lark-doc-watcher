import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { LarkBotConfig } from "../src/config.js";
import { LarkCommentHandler } from "../src/core/comment-handler.js";
import { StateStore } from "../src/core/state-store.js";
import { ReplyRejected, type LarkDocBot } from "../src/lark/types.js";

const dir = process.argv[2]!;
const statePath = join(dir, "state.sqlite");
const initial = !existsSync(statePath);
const record = (action: string) =>
  appendFileSync(join(dir, "actions"), action + "\n");
const role: LarkBotConfig = {
  id: "pm",
  name: "PM",
  appId: "pm",
  appSecret: "test",
  engine: "claude",
  role: "product",
  larkProfile: "pm",
  cwd: ".",
};
const stateStore = new StateStore(statePath);
let revision = 1;
const bot: LarkDocBot = {
  appId: role.appId,
  close() {},
  getConnectionState: () => "connected",
  getIdentity: async () => ({ openId: "bot", name: "PM" }),
  async setCommentWorking() {},
  async getCommentContext() {
    return {
      commentId: "c",
      isWhole: true,
      latestText: "简化",
      replies: [{ replyId: "r", text: "简化" }],
    };
  },
  async getDocumentSnapshot(fileToken, fileType) {
    return {
      fileToken,
      fileType,
      url: "",
      revision,
      rawContent: revision === 1 ? "原文" : "新文",
      blocks: [{ id: "block", text: revision === 1 ? "原文" : "新文" }],
    };
  },
  async applyChanges() {
    record("write");
    return ++revision;
  },
  async replyToComment() {
    throw Error("expected chunked reply");
  },
  async sendChunk(_, text) {
    if (initial && text.startsWith("[2/2]")) {
      record("rejected");
      throw new ReplyRejected("offline fixture");
    }
    record(text.slice(0, 5));
    return "ok";
  },
};
const handler = new LarkCommentHandler({
  stateStore,
  config: {
    statePath,
    bots: [role],
    cli: { engine: "claude", cwd: ".", timeoutMs: 5000 },
    reuseSession: false,
    allowedFileTokens: [],
    fileTypes: ["docx"],
  },
  async executeAgent() {
    record("agent");
    return {
      answer: JSON.stringify({
        answer: "改".repeat(1200),
        edits: [{ blockId: "block", before: "原文", after: "新文" }],
      }),
    };
  },
});
if (initial)
  await handler.schedule(role, bot, {
    eventId: "event",
    fileToken: "doc",
    fileType: "docx",
    commentId: "c",
    replyId: "r",
    senderOpenId: "user",
    senderUnionId: "",
    mentionedBot: true,
  });
else await handler.recover(role, bot);
// 故意跳过 handler.stop() 和数据库 close()，由下一个进程从磁盘恢复。
process.exit(0);
