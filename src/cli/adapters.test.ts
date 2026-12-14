import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgyAdapter } from "./agy-adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { runCli } from "./runner.js";
import type { CliAdapter } from "./types.js";

describe("CLI adapters & runner", () => {
  it("ClaudeAdapter 支持首次/续聊参数并解析 stream-json 事件", () => {
    const adapter = new ClaudeAdapter();
    assert.deepEqual(adapter.buildResumeArgs("hi", "s1").slice(0, 2), [
      "--resume",
      "s1",
    ]);
    assert.deepEqual(
      adapter.parseEvents(
        JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
      ),
      [{ type: "session", sessionId: "s1" }],
    );

    const res = adapter.parseEvents(
      JSON.stringify({
        type: "result",
        is_error: false,
        result: "最终分析结果",
        session_id: "s1",
        duration_ms: 1200,
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    );
    assert.equal(res[0]?.type, "result");
    if (res[0]?.type === "result") {
      assert.equal(res[0].answer, "最终分析结果");
      assert.equal(res[0].stats?.totalTokens, 150);
    }
  });

  it("CodexAdapter 支持续聊参数并解析 JSONL 事件", () => {
    const adapter = new CodexAdapter();
    assert.ok(adapter.buildResumeArgs("hi", "t1").includes("resume"));
    assert.deepEqual(
      adapter.parseEvents(
        JSON.stringify({ type: "thread.started", thread_id: "t1" }),
      ),
      [{ type: "session", sessionId: "t1" }],
    );

    const msg = adapter.parseEvents(
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Codex 回复内容" },
      }),
    );
    assert.equal(msg[0]?.type, "result");
    if (msg[0]?.type === "result") {
      assert.equal(msg[0].answer, "Codex 回复内容");
      assert.equal(msg[0].complete, false);
    }
  });

  it("AgyAdapter 解析 init、step_update 与 result 事件", () => {
    const adapter = new AgyAdapter("10m");
    assert.equal(adapter.promptTransport, "arg");
    assert.ok(adapter.buildResumeArgs("hello", "conv_1").includes("--conversation"));

    assert.deepEqual(
      adapter.parseEvents(
        JSON.stringify({ event: "init", conversation_id: "conv_1" }),
      ),
      [{ type: "session", sessionId: "conv_1" }],
    );

    const resultEvents = adapter.parseEvents(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_1",
          status: "SUCCESS",
          response: "Antigravity 回复",
          usage: { total_tokens: 320 },
        },
      }),
    );
    assert.equal(resultEvents[0]?.type, "result");
    if (resultEvents[0]?.type === "result") {
      assert.equal(resultEvents[0].answer, "Antigravity 回复");
      assert.equal(resultEvents[0].stats?.totalTokens, 320);
    }
  });

  it("runCli 通过 UTF-8 stdin 传递提示词并汇总 JSONL 结果", async () => {
    const fakeAdapter: CliAdapter = {
      id: "claude",
      command: process.execPath,
      displayName: "FakeNodeCli",
      promptTransport: "stdin",
      buildArgs: () => [
        "-e",
        [
          "let buf = '';",
          "process.stdin.setEncoding('utf8');",
          "process.stdin.on('data', (c) => buf += c);",
          "process.stdin.on('end', () => {",
          "  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ECHO:' + buf.trim(), session_id: 'fake-1' }));",
          "});",
        ].join(""),
      ],
      buildResumeArgs: () => [],
      parseEvents: (line) => new ClaudeAdapter().parseEvents(line),
    };

    const result = await runCli({
      adapter: fakeAdapter,
      prompt: "中文长提示词验证 @ceo",
      cwd: process.cwd(),
      timeoutMs: 10_000,
    });

    assert.equal(result.answer, "ECHO:中文长提示词验证 @ceo");
    assert.equal(result.sessionId, "fake-1");
  });
});
