/** 由 Pi 的 -e 加载。文档和身份来自监听器，不接受模型指定命令、路径或其他文档。 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveCliCommand } from "./command-resolver.js";

const executeFile = promisify(execFile);
const inputSchema = z.strictObject({
  command: z.enum(["fetch", "str_replace", "block_replace", "block_insert_after", "block_delete"]),
  keyword: z.string().min(1).max(500).optional().describe("fetch 时按关键词缩小范围"),
  pattern: z.string().min(1).max(4000).optional().describe("str_replace 的单行原文"),
  blockId: z.string().regex(/^(?:[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|-1)$/).optional()
    .describe("单个目标块 ID，插入文末可用 -1"),
  content: z.string().optional().describe("替换或插入的纯文本，换行分段"),
});

export function buildDocCall(profile: string, doc: string, input: unknown) {
  if (!profile || !doc) throw new Error("缺少当前机器人或文档上下文");
  const { command, keyword, pattern, blockId, content } = inputSchema.parse(input);
  const args = [
    "--profile", profile, "docs", command === "fetch" ? "+fetch" : "+update",
    "--as", "bot", "--doc", doc,
  ];
  if (command === "fetch") {
    args.push("--detail", "full");
    if (keyword) args.push("--scope", "keyword", "--keyword", keyword);
    return { args };
  }
  args.push("--command", command);
  if (command === "str_replace") {
    if (!pattern || /[\r\n]/.test(pattern)) throw new Error("需要单行 pattern");
    args.push("--pattern", pattern);
  } else {
    if (!blockId || (blockId === "-1" && command !== "block_insert_after")) {
      throw new Error("需要目标 blockId");
    }
    args.push("--block-id", blockId);
    if (command === "block_delete") return { args };
  }
  if (content === undefined || (command !== "str_replace" && !content.trim())) {
    throw new Error("需要 content");
  }
  // 输入始终走 stdin，转义 XML，避免 @file 及图片/附件语法读取本地资源。
  const text = content.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const stdin = command === "str_replace"
    ? text.replace(/\r?\n/g, "<br/>")
    : `<p>${text.replace(/\r?\n/g, "</p><p>")}</p>`;
  args.push("--doc-format", "xml", "--content", "-");
  return { args, stdin };
}

const docTool = {
  name: "lark_doc",
  label: "飞书文档",
  executionMode: "sequential",
  description: "以当前机器人读取当前文档（fetch，最多返回 16000 字符，可用 keyword）或按原文/块 ID 局部修改。",
  parameters: z.toJSONSchema(inputSchema, { target: "draft-7" }),
  async execute(_id: string, input: unknown, signal?: AbortSignal) {
    const { args, stdin } = buildDocCall(
      process.env.WATCHER_LARK_PROFILE ?? "",
      process.env.WATCHER_LARK_DOC ?? "",
      input,
    );
    const cli = resolveCliCommand("lark-cli");
    const task = executeFile(cli.command, [...cli.argsPrefix, ...args], {
      windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024,
    });
    // 子进程提前退出的 EPIPE 由 execFile 的 Promise 统一处理，不回传本地命令行和 stderr。
    task.child.stdin?.on("error", () => {}).end(stdin, "utf8");
    const { stdout } = await task.catch((cause) => {
      throw new Error("飞书文档操作失败，请检查机器人权限和操作参数。", { cause });
    });
    const text = stdout.length > 16_000
      ? stdout.slice(0, 16_000) + "\n（结果已截断，请使用 keyword 缩小范围）"
      : stdout;
    return { content: [{ type: "text", text }], details: {} };
  },
};

export default function register(pi: { registerTool(tool: typeof docTool): void }) {
  pi.registerTool(docTool);
}
