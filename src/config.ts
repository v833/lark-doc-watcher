/**
 * 飞书云文档多 Bot 监听器配置加载与 Zod 校验（参照 agent-os config/bots.json）：
 * 支持加载本地 .env，并可配置 envFallbackPath 自动复用本机 agent-os/.env 中的飞书应用凭证。
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parse as parseDotenv } from "dotenv";
import { z } from "zod";
import { CLI_ENGINES, type CliEngineId } from "./cli/types.js";
import type { LarkFileType } from "./lark/types.js";

const positive = z.number().int().positive().max(2147483647);
export const schedulerSchema = z.object({
  maxConcurrency: positive.default(4),
  maxConcurrencyPerBot: positive.default(2),
  documentWriteConcurrency: z.literal(1).default(1),
  maxQueueSize: positive.default(200),
  queueTimeoutMs: positive.default(600000),
});
const roleOptions = z.object({
  session: z
    .object({
      scope: z
        .enum(["none", "document", "thread", "user-document"])
        .default("document"),
      ttlHours: positive.default(72),
      maxTurns: positive.default(30),
    })
    .optional(),
  model: z.string().trim().min(1).optional(),
  thinking: z.enum(["low", "medium", "high"]).optional(),
  editMode: z.enum(["direct", "approval", "suggest"]).optional(),
  timeoutMs: positive.optional(),
});
const BotEntrySchema = z.object({
  ...roleOptions.shape,
  id: z.string().trim().min(1, "bot id 不能为空"),
  name: z.string().trim().min(1, "bot 名称不能为空"),
  appIdEnv: z.string().trim().min(1, "appIdEnv 不能为空"),
  appSecretEnv: z.string().trim().min(1, "appSecretEnv 不能为空"),
  /** lark-cli profile 名称，缺省与 id 一致。 */
  larkProfile: z.string().trim().min(1).optional(),
  engine: z.enum(CLI_ENGINES).optional(),
  cwd: z.string().trim().min(1).optional(),
  role: z.string().trim().min(1).default("飞书文档 AI 协作助手"),
  systemPrompt: z.string().trim().optional(),
  proxy: z.string().trim().optional(),
  enabled: z.boolean().default(true),
});

const WatcherFileConfigSchema = z.object({
  /** 可选：回退读取外部 .env 文件（如本机 ../agent-os/.env）以复用已有飞书应用凭证。 */
  envFallbackPath: z.string().trim().optional(),
  scheduler: schedulerSchema.prefault({}),
  statePath: z.string().trim().min(1).default("data/lark-watcher-state.json"),
  /** 允许监听的飞书文档类型，默认覆盖 docx / doc。 */
  fileTypes: z
    .array(z.enum(["doc", "docx", "sheet", "bitable", "slides", "file"]))
    .min(1)
    .default(["docx", "doc"]),
  /** 同一文档 × 同一机器人是否复用 CLI 会话上下文（默认 true）。 */
  reuseSession: z.boolean().default(true),
  /** 是否允许在仅被 @ 但未配置特定白名单时监听全部文档（默认 true）。 */
  allowedFileTokens: z.array(z.string().trim().min(1)).default([]),
  cli: z
    .object({
      engine: z.enum(CLI_ENGINES).default("claude"),
      cwd: z.string().trim().min(1).default("."),
      timeoutMs: positive.min(5_000).default(300_000),
      proxy: z.string().trim().optional(),
    })
    .default({
      engine: "claude",
      cwd: ".",
      timeoutMs: 300_000,
    }),
  bots: z
    .array(BotEntrySchema)
    .min(1, "至少配置一个飞书 Bot")
    .superRefine((entries, ctx) => {
      const seenIds = new Set<string>();
      const seenProfiles = new Set<string>();
      entries.forEach((entry, index) => {
        if (seenIds.has(entry.id)) {
          ctx.addIssue({
            code: "custom",
            message: `bot id "${entry.id}" 重复，会导致队列与会话键碰撞`,
            path: [index, "id"],
          });
        }
        seenIds.add(entry.id);
        const profile = entry.larkProfile ?? entry.id;
        if (seenProfiles.has(profile)) {
          ctx.addIssue({
            code: "custom",
            message: `larkProfile "${profile}" 重复，多个 bot 会共用同一飞书凭证`,
            path: [index, "larkProfile"],
          });
        }
        seenProfiles.add(profile);
      });
    }),
});

export interface LarkBotConfig extends z.infer<typeof roleOptions> {
  id: string;
  name: string;
  appId: string;
  appSecret: string;
  larkProfile: string;
  engine: CliEngineId;
  cwd: string;
  role: string;
  systemPrompt?: string;
  proxy?: string;
}

export interface LarkWatcherConfig {
  scheduler?: Partial<z.infer<typeof schedulerSchema>>;
  statePath: string;
  fileTypes: LarkFileType[];
  reuseSession: boolean;
  allowedFileTokens: string[];
  cli: {
    engine: CliEngineId;
    cwd: string;
    timeoutMs: number;
    proxy?: string;
  };
  bots: LarkBotConfig[];
}

function resolvePathFromBase(baseDir: string, target: string): string {
  return isAbsolute(target) ? target : resolve(baseDir, target);
}

function loadFallbackEnv(filePath: string | undefined): Record<string, string> {
  if (!filePath || !existsSync(filePath)) return {};
  try {
    return parseDotenv(readFileSync(filePath, "utf-8"));
  } catch (error) {
    console.warn(
      `[配置] 读取回退环境变量文件失败 (${filePath}):`,
      (error as Error).message,
    );
    return {};
  }
}

export function loadLarkWatcherConfig(options?: {
  configPath?: string;
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
}): LarkWatcherConfig {
  const baseDir = options?.baseDir ?? process.cwd();
  const env = options?.env ?? process.env;
  const configPath = resolvePathFromBase(
    baseDir,
    options?.configPath ?? env.WATCHER_CONFIG_PATH ?? "config/bots.json",
  );

  if (!existsSync(configPath)) {
    throw new Error(
      `找不到飞书监听配置文件: ${configPath}。请先复制 config/bots.example.json 为 config/bots.json。`,
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch (error) {
    throw new Error(
      `解析配置文件失败 (${configPath}): ${(error as Error).message}`,
      { cause: error },
    );
  }

  const parsed = WatcherFileConfigSchema.parse(rawJson);
  const fallbackEnvPath =
    env.ENV_FALLBACK_PATH?.trim() || parsed.envFallbackPath?.trim();
  const fallbackEnv = loadFallbackEnv(
    fallbackEnvPath ? resolvePathFromBase(baseDir, fallbackEnvPath) : undefined,
  );
  const mergedEnv: Record<string, string | undefined> = {
    ...fallbackEnv,
    ...env,
  };

  const defaultCwd = resolvePathFromBase(baseDir, parsed.cli.cwd);
  const defaultProxy =
    parsed.cli.proxy?.trim() ||
    mergedEnv.HTTPS_PROXY?.trim() ||
    mergedEnv.HTTP_PROXY?.trim() ||
    undefined;

  const bots: LarkBotConfig[] = [];
  const missingCredentials: string[] = [];
  for (const entry of parsed.bots) {
    if (!entry.enabled) continue;
    const appId = mergedEnv[entry.appIdEnv]?.trim();
    const appSecret = mergedEnv[entry.appSecretEnv]?.trim();
    if (!appId || !appSecret) {
      missingCredentials.push(
        `Bot "${entry.id}" 缺少飞书凭证环境变量 ${entry.appIdEnv} / ${entry.appSecretEnv}`,
      );
      continue;
    }
    bots.push({
      ...roleOptions.parse(entry),
      id: entry.id,
      name: entry.name,
      appId,
      appSecret,
      larkProfile: entry.larkProfile ?? entry.id,
      engine: entry.engine ?? parsed.cli.engine,
      cwd: entry.cwd ? resolvePathFromBase(baseDir, entry.cwd) : defaultCwd,
      role: entry.role,
      ...(entry.systemPrompt ? { systemPrompt: entry.systemPrompt } : {}),
      ...(entry.proxy?.trim()
        ? { proxy: entry.proxy.trim() }
        : defaultProxy
          ? { proxy: defaultProxy }
          : {}),
    });
  }

  if (bots.length === 0) {
    throw new Error(
      missingCredentials.join("\n") ||
        "config/bots.json 中没有 enabled=true 的飞书 Bot",
    );
  }
  for (const message of missingCredentials)
    console.warn("[跳过未配置的机器人]", message);

  const rawTimeout = mergedEnv.CLI_TIMEOUT_MS?.trim();
  const timeoutMs =
    rawTimeout &&
    /^\d+$/.test(rawTimeout) &&
    Number(rawTimeout) >= 5_000 &&
    Number(rawTimeout) <= 2147483647
      ? Number(rawTimeout)
      : parsed.cli.timeoutMs;

  return {
    scheduler: parsed.scheduler,
    statePath: resolvePathFromBase(baseDir, parsed.statePath),
    fileTypes: parsed.fileTypes,
    reuseSession: parsed.reuseSession,
    allowedFileTokens: parsed.allowedFileTokens,
    cli: {
      engine: parsed.cli.engine,
      cwd: defaultCwd,
      timeoutMs,
      ...(defaultProxy ? { proxy: defaultProxy } : {}),
    },
    bots,
  };
}
