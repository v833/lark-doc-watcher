import type { LarkBotConfig } from "../config.js";
import { startLarkDocBot } from "../lark/bot.js";
import type { LarkDocBot } from "../lark/types.js";
import type { LarkCommentHandler } from "./comment-handler.js";

interface Entry {
  bot?: LarkDocBot;
  identity?: string;
  retry?: NodeJS.Timeout;
  failures: number;
  engineAvailable: boolean;
}
export class BotManager {
  private entries = new Map<string, Entry>();
  private stopped = false;
  constructor(
    private handler: LarkCommentHandler,
    private startBot = startLarkDocBot,
    private healthCheck: (role: LarkBotConfig) => Promise<boolean> = async () =>
      true,
  ) {}
  status() {
    return [...this.entries].map(([id, e]) => ({
      id,
      identified: !!e.identity,
      engineAvailable: e.engineAvailable,
      connection: e.bot?.getConnectionState() ?? "failed",
      ready:
        e.engineAvailable &&
        !!e.identity &&
        e.bot?.getConnectionState() === "connected",
      failures: e.failures,
    }));
  }
  start(roles: LarkBotConfig[]) {
    return Promise.allSettled(roles.map((role) => this.connect(role)));
  }
  private async connect(role: LarkBotConfig, failures = 0) {
    if (this.stopped) return;
    const entry: Entry = { failures, engineAvailable: false };
    this.entries.set(role.id, entry);
    const retry = () => {
      if (this.stopped || entry.retry || this.entries.get(role.id) !== entry)
        return;
      entry.failures++;
      entry.retry = setTimeout(
        () => {
          entry.bot?.close();
          void this.connect(role, entry.failures);
        },
        Math.min(60000, 1000 * 2 ** Math.min(6, entry.failures - 1)),
      );
    };
    try {
      entry.bot = this.startBot({
        appId: role.appId,
        appSecret: role.appSecret,
        deferConnect: true,
        onComment: async (c, bot) => {
          if (
            !entry.identity ||
            this.stopped ||
            this.entries.get(role.id) !== entry
          )
            throw Error("机器人未就绪");
          this.handler.schedule(role, bot, c, entry.identity);
        },
        onConnectionState: (connection) => {
          if (this.stopped || this.entries.get(role.id) !== entry) return;
          if (connection === "failed") retry();
          if (connection === "connected") {
            clearTimeout(entry.retry);
            entry.retry = undefined;
            entry.failures = 0;
          }
          console.log(
            JSON.stringify({
              bot: role.id,
              connection,
              identified: !!entry.identity,
            }),
          );
        },
      });
      const [identity, available] = await Promise.all([
        entry.bot.getIdentity(),
        this.healthCheck(role).catch(() => false),
      ]);
      entry.engineAvailable = available;
      if (!available) console.warn("[引擎自检未通过]", role.id, role.engine);
      if (this.stopped) return;
      entry.identity = identity.openId;
      console.log(JSON.stringify({ bot: role.id, identified: true }));
      void this.handler
        .recover(role, entry.bot, entry.identity)
        .catch((e) => console.error("[恢复失败]", role.id, e.message));
      entry.bot.connect?.();
    } catch (e) {
      entry.bot?.close();
      entry.bot = undefined;
      console.error("[机器人启动失败]", role.id, (e as Error).message);
      retry();
    }
  }
  async stop() {
    this.stopped = true;
    const drain = this.handler.stop();
    for (const entry of this.entries.values()) {
      clearTimeout(entry.retry);
      entry.bot?.close();
    }
    await drain;
  }
}
