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
