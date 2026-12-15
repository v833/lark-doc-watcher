/** Pi 只读工具，文档和身份由监听器固定。 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveCliCommand } from "./command-resolver.js";

const executeFile = promisify(execFile);
const inputSchema = z.strictObject({
  command: z.literal("fetch"),
  keyword: z.string().min(1).max(500).optional(),
});

export function buildDocCall(profile: string, doc: string, input: unknown) {
  if (!profile || !doc) throw new Error("缺少当前机器人或文档上下文");
  const { keyword } = inputSchema.parse(input);
  const args = [
    "--profile",
    profile,
    "docs",
    "+fetch",
    "--as",
    "bot",
    "--doc",
    doc,
    "--detail",
    "full",
  ];
  if (keyword) args.push("--scope", "keyword", "--keyword", keyword);
  return { args };
}

const docTool = {
  name: "lark_doc",
  label: "飞书文档",
  executionMode: "sequential",
  description: "只读当前文档，最多返回 16000 字符，可用 keyword 定位。",
  parameters: z.toJSONSchema(inputSchema, { target: "draft-7" }),
  async execute(_id: string, input: unknown, signal?: AbortSignal) {
    const { args } = buildDocCall(
      process.env.WATCHER_LARK_PROFILE ?? "",
      process.env.WATCHER_LARK_DOC ?? "",
      input,
    );
    const cli = resolveCliCommand("lark-cli");
    const task = executeFile(cli.command, [...cli.argsPrefix, ...args], {
      windowsHide: true,
      signal,
      maxBuffer: 8 * 1024 * 1024,
    });
    task.child.stdin?.on("error", () => {}).end();
    const { stdout } = await task.catch((cause) => {
      throw new Error("飞书文档读取失败，请检查机器人权限和操作参数。", {
        cause,
      });
    });
    const text =
      stdout.length > 16_000
        ? stdout.slice(0, 16_000) + "\n（结果已截断，请使用 keyword 缩小范围）"
        : stdout;
    return { content: [{ type: "text", text }], details: {} };
  },
};

export default function register(pi: {
  registerTool(tool: typeof docTool): void;
}) {
  pi.registerTool(docTool);
}
