import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadLarkWatcherConfig } from "./config.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("loadLarkWatcherConfig", () => {
  it("支持从 envFallbackPath 回退读取飞书凭证，并允许当前 env 覆盖", () => {
    const dir = createTempDir();
    const fallbackEnv = join(dir, "fallback.env");
    writeFileSync(
      fallbackEnv,
      "FEISHU_CEO_APP_ID=cli_from_fallback\nFEISHU_CEO_APP_SECRET=sec_fallback\n",
      "utf-8",
    );

    const cfgPath = join(dir, "bots.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        envFallbackPath: fallbackEnv,
        bots: [
          {
            id: "ceo",
            name: "CEO 助理",
            appIdEnv: "FEISHU_CEO_APP_ID",
            appSecretEnv: "FEISHU_CEO_APP_SECRET",
            role: "CEO 助理",
          },
        ],
      }),
      "utf-8",
    );

    const loaded = loadLarkWatcherConfig({
      configPath: cfgPath,
      baseDir: dir,
      env: { FEISHU_CEO_APP_ID: "cli_override" },
    });

    assert.equal(loaded.bots.length, 1);
    assert.equal(loaded.bots[0]?.appId, "cli_override");
    assert.equal(loaded.bots[0]?.appSecret, "sec_fallback");
    assert.equal(loaded.bots[0]?.engine, "claude");
  });

  it("Pi 可用作默认引擎或单个机器人的独立引擎", () => {
    const configPath = join(createTempDir(), "bots.json");
    const bot = { name: "测试", appIdEnv: "ID", appSecretEnv: "SECRET" };
    for (const engine of ["pi", "claude"]) {
      writeFileSync(
        configPath,
        JSON.stringify({
          cli: { engine },
          bots: [
            { ...bot, id: "default" },
            { ...bot, id: "reviewer", engine: "pi" },
            { ...bot, id: "qa", engine: "codex" },
          ],
        }),
      );
      const config = loadLarkWatcherConfig({
        configPath,
        env: { ID: "id", SECRET: "secret" },
      });
      assert.deepEqual(
        config.bots.map((b) => b.engine),
        [engine, "pi", "codex"],
      );
    }
  });

  it("拒绝重复的 bot id 或 larkProfile", () => {
    const dir = createTempDir();
    const cfgPath = join(dir, "bots.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        bots: [
          { id: "dup", name: "A", appIdEnv: "A_ID", appSecretEnv: "A_SEC" },
          { id: "dup", name: "B", appIdEnv: "B_ID", appSecretEnv: "B_SEC" },
        ],
      }),
      "utf-8",
    );
    assert.throws(
      () =>
        loadLarkWatcherConfig({
          configPath: cfgPath,
          baseDir: dir,
          env: { A_ID: "1", A_SEC: "1", B_ID: "2", B_SEC: "2" },
        }),
      /重复/,
    );
  });

  it("单个角色凭证缺失时保留其他角色及调度策略", () => {
    const configPath = join(createTempDir(), "bots.json");
    const role = {
      id: "ok",
      name: "test",
      appIdEnv: "ID",
      appSecretEnv: "SECRET",
      session: { scope: "thread" },
      editMode: "approval",
      thinking: "high",
    };
    writeFileSync(
      configPath,
      JSON.stringify({
        scheduler: { maxConcurrency: 2 },
        bots: [role, { ...role, id: "missing", appSecretEnv: "NOT_SET" }],
      }),
    );
    const cfg = loadLarkWatcherConfig({
      configPath,
      env: { ID: "id", SECRET: "test" },
    });
    assert.equal(cfg.bots.length, 1);
    assert.equal(cfg.bots[0]?.session?.scope, "thread");
    assert.equal(cfg.bots[0]?.editMode, "approval");
    assert.equal(cfg.scheduler?.maxConcurrency, 2);
    assert.equal(cfg.scheduler?.documentWriteConcurrency, 1);
  });
  it("缺少必需凭证环境变量时报错", () => {
    const dir = createTempDir();
    const cfgPath = join(dir, "bots.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        bots: [
          {
            id: "ceo",
            name: "CEO 助理",
            appIdEnv: "MISSING_APP_ID",
            appSecretEnv: "MISSING_APP_SECRET",
            role: "CEO 助理",
          },
        ],
      }),
      "utf-8",
    );

    assert.throws(
      () =>
        loadLarkWatcherConfig({
          configPath: cfgPath,
          baseDir: dir,
          env: {},
        }),
      /MISSING_APP_ID/,
    );
  });
});
