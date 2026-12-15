import { it } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { StateStore } from "./state-store.js";

it("process restart after partial reply never replays the agent, document change or confirmed chunk", () => {
  const dir = mkdtempSync(join(tmpdir(), "watcher-restart-"));
  try {
    for (const phase of ["REPLY_FAILED", "COMPLETED", "COMPLETED"]) {
      const child = spawnSync(
        process.execPath,
        ["--import", "tsx", "tests/restart-worker.ts", dir],
        {
          encoding: "utf8",
          timeout: 20000,
        },
      );
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      const store = new StateStore(join(dir, "state.sqlite"));
      try {
        const task = store.find("pm:event")!;
        assert.equal(task.phase, phase);
        assert.equal(task.revision, 2);
        assert.equal(
          store.remaining(task.id).length,
          phase === "REPLY_FAILED" ? 1 : 0,
        );
      } finally {
        store.close();
      }
    }
    assert.deepEqual(
      readFileSync(join(dir, "actions"), "utf8").trim().split("\n"),
      ["agent", "write", "[1/2]", "rejected", "[2/2]"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
