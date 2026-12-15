import { it } from "node:test";
import assert from "node:assert/strict";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { PiAdapter } from "./pi-adapter.js";
import { AgyAdapter } from "./agy-adapter.js";
import { runCli } from "./runner.js";
import type { CliAdapter } from "./types.js";

const msg = {
  type: "item.completed",
  item: { type: "agent_message", text: "准备开始处理" },
};
const pi = (stopReason: string) => ({
  type: "agent_end",
  messages: [
    { role: "assistant", stopReason, content: [{ type: "text", text: "ok" }] },
  ],
});
const agy = (status: string) => ({
  event: "result",
  result: { status, response: "ok" },
});
const claude = (subtype: string) => ({ type: "result", subtype, result: "ok" });
const cases: [CliAdapter, unknown[], unknown, unknown, unknown][] = [
  [
    new CodexAdapter(),
    [msg, { type: "turn.completed" }],
    { type: "turn.failed" },
    { type: "turn.cancelled" },
    msg,
  ],
  [
    new ClaudeAdapter(),
    [claude("success")],
    claude("error_max_turns"),
    claude("cancelled"),
    { type: "assistant" },
  ],
  [
    new AgyAdapter(),
    [agy("SUCCESS")],
    agy("FAILED"),
    agy("CANCELLED"),
    agy("RUNNING"),
  ],
  [
    new PiAdapter(),
    [pi("stop")],
    pi("error"),
    pi("aborted"),
    { type: "message_end" },
  ],
];
for (const [adapter, success, error, cancel, interim] of cases) {
  const run = (events: unknown[]) =>
    runCli({
      cwd: process.cwd(),
      prompt: "",
      adapter: {
        ...adapter,
        command: process.execPath,
        buildArgs: () => [
          "-e",
          `console.log(${JSON.stringify(events.map((e) => JSON.stringify(e)).join("\n"))})`,
        ],
        buildResumeArgs: () => [],
        parseEvents: (line) => adapter.parseEvents(line),
      },
    });
  it(`${adapter.id} requires an explicit successful terminal event`, async () => {
    assert.ok((await run(success)).answer);
    await assert.rejects(run([interim]));
    await assert.rejects(run([error]));
    await assert.rejects(run([cancel]), { name: "AbortError" });
    if (adapter.id === "codex")
      await assert.rejects(run([...success, { type: "turn.started" }]), {
        name: "IncompleteError",
      });
  });
}
