import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { PiAdapter } from "./pi-adapter.js";
import { buildDocCall } from "./pi-doc-tool.js";
import { runCli } from "./runner.js";

const pi = new PiAdapter({ sessionDir: "data/pi-sessions" });
const sessionId = randomUUID();
const text = (value: string) => ({ type: "text", text: value });
const end = (...messages: unknown[]) => JSON.stringify({ type: "agent_end", messages });

describe("Pi CLI", () => {
  it("通过 stdin 传参，只开放文档工具，按完整 UUID 续聊", () => {
    const args = pi.buildArgs("提示词");
    assert.equal(pi.promptTransport, "stdin");
    assert.deepEqual(args.slice(0, 3), ["-p", "--mode", "json"]);
    assert.ok(!args.includes("提示词"));
    assert.ok(args.includes("--no-extensions") && args.includes("--no-builtin-tools"));
    assert.ok(existsSync(args[args.indexOf("-e") + 1]!));
    assert.equal(args[args.indexOf("--tools") + 1], "lark_doc");
    assert.equal(args[args.indexOf("--session-dir") + 1], "data/pi-sessions");
    assert.deepEqual(pi.buildResumeArgs("追问", sessionId), [...args, "--session", sessionId]);
    assert.throws(() => pi.buildResumeArgs("追问", "../other.jsonl"), /Invalid Pi session/);
    assert.ok(pi.isSessionUnavailable(`No session found matching '${sessionId}'`));
    assert.ok(!pi.isSessionUnavailable("model not found"));
    const ephemeral = new PiAdapter({ reuseSession: false });
    assert.ok(ephemeral.buildArgs("").includes("--no-session"));
    assert.ok(!ephemeral.buildResumeArgs("", sessionId).includes("--session"));
  });

  it("解析会话和工具进度，仅将最后一条成功回答的文本作为评论", () => {
    const parse = (value: unknown) => pi.parseEvents(JSON.stringify(value));
    assert.deepEqual(parse({ type: "session", id: sessionId }), [{ type: "session", sessionId }]);
    const tool = { toolCallId: "call", toolName: "lark_doc" };
    assert.equal(parse({ type: "tool_execution_start", ...tool })[0]?.type, "tool_start");
    assert.deepEqual(parse({ type: "tool_execution_end", ...tool, isError: true }), [
      { type: "tool_end", toolUseId: "call", failed: true },
    ]);
    const interim = { role: "assistant", stopReason: "toolUse", content: [text("处理中")], usage: { totalTokens: 10 } };
    assert.deepEqual(parse({ type: "message_end", message: interim }), []);
    const events = pi.parseEvents(end(interim, { role: "toolResult", content: [text("工具结果")] }, {
      role: "assistant", stopReason: "stop", usage: { totalTokens: 20 },
      content: [{ type: "thinking", thinking: "内部内容" }, text("第一行"), text("第二行")],
    }));
    assert.deepEqual(events, [{
      type: "result", complete: true, answer: "第一行\n第二行", stats: { turns: 2, totalTokens: 30 },
    }]);
  });

  it("忽略非事件输出，不回写错误、截断、工具调用或空答案", () => {
    for (const line of ["null", "{}", "not JSON"]) assert.deepEqual(pi.parseEvents(line), []);
    for (const stopReason of ["aborted", "error", "length", "toolUse"]) {
      const events = pi.parseEvents(end({ role: "assistant", stopReason, content: [text("未完成")] }));
      assert.equal(events[0]?.type, "error");
    }
    assert.equal(pi.parseEvents(end({ role: "assistant", stopReason: "stop", content: [] }))[0]?.type, "error");
  });

  it("Pi 内部重试成功后，runner 不再上报首次错误", async () => {
    const output = [
      end({ role: "assistant", stopReason: "error", errorMessage: "temporary" }),
      JSON.stringify({ type: "auto_retry_start" }),
      end({ role: "assistant", stopReason: "stop", content: [text("成功")] }),
    ].join("\n");
    const result = await runCli({
      cwd: process.cwd(), prompt: "测试",
      adapter: {
        ...pi, command: process.execPath,
        buildArgs: () => ["-e", `console.log(${JSON.stringify(output)})`],
        buildResumeArgs: () => [], parseEvents: (line) => pi.parseEvents(line),
      },
    });
    assert.equal(result.answer, "成功");
  });
});

describe("Pi lark_doc", () => {
  const call = (input: unknown) => buildDocCall("product", "doc1", input);

  it("固定文档、profile 和 bot 身份，正文只作为转义后的 stdin 传递", () => {
    const fetch = call({ command: "fetch", keyword: "方案" });
    assert.deepEqual(fetch.args, [
      "--profile", "product", "docs", "+fetch", "--as", "bot", "--doc", "doc1",
      "--detail", "full", "--scope", "keyword", "--keyword", "方案",
    ]);
    const update = call({ command: "block_replace", blockId: "b1", content: '@./file\n<img path="@./file"/>' });
    assert.ok(update.args.includes("+update"));
    assert.deepEqual(update.args.slice(-2), ["--content", "-"]);
    assert.equal(update.stdin, '<p>@./file</p><p>&lt;img path="@./file"/&gt;</p>');
    assert.equal(call({ command: "str_replace", pattern: "旧", content: "新" }).stdin, "新");
  });

  it("拒绝跨文档、换身份、全文覆盖和缺少定位参数的操作", () => {
    for (const input of [
      { command: "fetch", doc: "other" }, { command: "fetch", profile: "other" },
      { command: "overwrite", content: "替换" }, { command: "block_delete", blockId: "a,b" },
      { command: "str_replace", content: "替换" }, { command: "block_replace", blockId: "b" },
    ]) assert.throws(() => call(input));
  });
});
