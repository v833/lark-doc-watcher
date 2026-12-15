import "dotenv/config";
import { defaultHttpInstance } from "@larksuiteoapi/node-sdk";
import { loadLarkWatcherConfig } from "./config.js";
import { createProvider } from "./cli/provider.js";
import { LarkCommentHandler } from "./core/comment-handler.js";
import { StateStore } from "./core/state-store.js";
import { BotManager } from "./core/bot-manager.js";

async function main() {
  if (process.argv.includes("--check")) {
    const db = new StateStore(":memory:");
    db.pending();
    db.close();
    console.log("运行依赖和 SQLite 可用");
    return;
  }
  // 本进程的 SDK 默认客户端用于身份查询、文档与评论 REST 调用。
  defaultHttpInstance.defaults.timeout = 30_000;
  const arg = process.argv.indexOf("--config");
  const config = loadLarkWatcherConfig({
    configPath: arg < 0 ? undefined : process.argv[arg + 1],
  });
  const db = new StateStore(config.statePath);
  const providers = new Map(
    config.bots.map((bot) => [bot.engine, createProvider(config, bot.engine)]),
  );
  const handler = new LarkCommentHandler({
    config,
    stateStore: db,
    executeAgent: (request) =>
      providers.get(request.botConfig.engine)!.execute(request),
    isSessionUnavailable: (bot, message) =>
      providers.get(bot.engine)!.unavailable(message),
  });
  const manager = new BotManager(handler, undefined, (role) =>
    providers.get(role.engine)!.healthCheck(),
  );
  let shuttingDown = false;
  const stop = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await manager.stop();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await manager.start(config.bots);
}
main().catch((e) => {
  console.error("[启动失败]", e.message);
  process.exit(1);
});
