/**
 * 飞书云文档多角色评论监听器入口：
 * 启动多台飞书 Bot 的 WSClient 实时长连接（drive.notice.comment_add_v1），
 * 当用户在飞书文档评论中 @ 任意角色时，自动调度本地 AI CLI 处理、修改文档并回复评论。
 */
import "dotenv/config";
import { dirname, join } from "node:path";
import { loadLarkWatcherConfig, type LarkWatcherConfig } from "./config.js";
import { AgyAdapter } from "./cli/agy-adapter.js";
import { ClaudeAdapter } from "./cli/claude-adapter.js";
import { CodexAdapter } from "./cli/codex-adapter.js";
import { PiAdapter } from "./cli/pi-adapter.js";
import { runCli } from "./cli/runner.js";
import type { CliAdapter, CliEngineId } from "./cli/types.js";
import { LarkCommentHandler } from "./core/comment-handler.js";
import { StateStore } from "./core/state-store.js";
import { startLarkDocBot } from "./lark/bot.js";
import type { LarkDocBot } from "./lark/types.js";

function createAdapterRegistry(config: LarkWatcherConfig): Record<CliEngineId, CliAdapter> {
  return {
    claude: new ClaudeAdapter(),
    codex: new CodexAdapter(),
    agy: new AgyAdapter(),
    pi: new PiAdapter({
      reuseSession: config.reuseSession,
      sessionDir: join(dirname(config.statePath), "pi-sessions"),
    }),
  };
}

function proxyEnvOf(proxy?: string): Record<string, string> | undefined {
  if (!proxy?.trim()) return undefined;
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
  };
}

function parseConfigPath(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config" && argv[i + 1]) {
      return argv[i + 1];
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const configPath = parseConfigPath(process.argv.slice(2));
  const config = loadLarkWatcherConfig({ configPath });
  const adapters = createAdapterRegistry(config);
  const stateStore = new StateStore(config.statePath);

  const handler = new LarkCommentHandler({
    config,
    stateStore,
    isSessionUnavailable: (botConfig, message) =>
      adapters[botConfig.engine].isSessionUnavailable?.(message) ?? false,
    executeAgent: async (request) => {
      const adapter = adapters[request.botConfig.engine];
      return runCli({
        adapter,
        prompt: request.prompt,
        cwd: request.cwd,
        sessionId: request.sessionId,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        env: {
          ...proxyEnvOf(request.botConfig.proxy),
          ...(adapter.id === "pi" && {
            WATCHER_LARK_PROFILE: request.botConfig.larkProfile,
            WATCHER_LARK_DOC: request.comment.fileToken,
          }),
        },
        onEvent: (event) => {
          if (event.type === "tool_start") {
            console.log(
              `  [${request.botConfig.name} 进度] ${event.label} (${event.toolName})`,
            );
          }
        },
      });
    },
  });

  const activeBots: LarkDocBot[] = [];

  await Promise.all(
    config.bots.map(async (botConfig) => {
      let resolveSelfOpenId!: (openId: string) => void;
      const selfOpenIdReady = new Promise<string>((resolve) => {
        resolveSelfOpenId = resolve;
      });

      const bot = startLarkDocBot({
        appId: botConfig.appId,
        appSecret: botConfig.appSecret,
        onConnectionState: (state) => {
          console.log(`[Bot ${botConfig.id.toUpperCase()}] 长连接状态=${state}`);
        },
        onComment: async (comment, liveBot) => {
          const resolvedSelfOpenId = await selfOpenIdReady;
          handler.schedule(botConfig, liveBot, comment, resolvedSelfOpenId);
        },
      });
      activeBots.push(bot);
      const identity = await bot.getIdentity();
      resolveSelfOpenId(identity.openId);
      console.log(
        `[Bot ${botConfig.id.toUpperCase()}] 就绪 name=${identity.name} open_id=${identity.openId} engine=${botConfig.engine} profile=${botConfig.larkProfile}`,
      );
    }),
  );

  console.log(
    `[Lark 文档监听] 已启动 bots=${config.bots.length} fileTypes=${config.fileTypes.join(",")} reuseSession=${config.reuseSession}`,
  );
  console.log("[提示] 在 Lark/飞书文档评论中 @ 上述任意机器人即可触发处理与回写");

  let shuttingDown = false;
  const shutdown = (signalName: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[系统] 收到 ${signalName}，正在等待在途任务收尾并断开飞书长连接...`);
    for (const bot of activeBots) {
      bot.close();
    }
    void handler
      .stop()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("[启动失败]", error instanceof Error ? error.message : error);
  process.exit(1);
});
