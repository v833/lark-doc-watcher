/**
 * 一键创建天然支持 @机器人 评论协作的飞书云文档：
 * 1. 使用指定 Bot 的 lark-cli profile 以 `--as bot` 创建文档（自动将当前用户授权为 full_access）；
 * 2. 可选传入 `--chat-id <oc_xxx>` 把团队群设为可编辑协作者，让群内全部 Bot 同时具备评论与编辑权限。
 */
import "dotenv/config";
import * as Lark from "@larksuiteoapi/node-sdk";
import { spawn } from "node:child_process";
import { resolveCliCommand } from "../cli/command-resolver.js";
import { loadLarkWatcherConfig } from "../config.js";

interface CreateDocArgs {
  botId: string;
  title: string;
  content: string;
  chatId?: string;
}

const DEFAULT_SAMPLE_CONTENT = `# 飞书文档 AI 协作测试页

## 一、待精简示例段落
在当前的研发协作流程中，由于跨部门沟通链路较长、需求背景散落在多个不同的聊天窗口和临时文档之中，导致每次评审都需要消耗大量人力反复核对上下文与历史结论，不仅降低了团队整体的推进效率，也容易在需求传递过程中丢失关键边界条件和验收标准。

## 二、试用说明
1. 用鼠标选中上面任意一段文字，点击右侧「评论」按钮。
2. 在评论区输入 \`@PM 简化这段话，提炼成 2 条要点\`。
3. 等待评论出现「正在输入中」表情，AI 会自动修改原文档正文并在评论下汇报改动。
`;

function parseArgs(argv: readonly string[]): CreateDocArgs {
  let botId = "product";
  let title = `AI 评论协作测试文档 (${new Date().toISOString().slice(0, 10)})`;
  let content = DEFAULT_SAMPLE_CONTENT;
  let chatId: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bot" && argv[i + 1]) {
      botId = argv[i + 1]!;
      i += 1;
    } else if (arg === "--title" && argv[i + 1]) {
      title = argv[i + 1]!;
      i += 1;
    } else if (arg === "--content" && argv[i + 1]) {
      content = argv[i + 1]!;
      i += 1;
    } else if (arg === "--chat-id" && argv[i + 1]) {
      chatId = argv[i + 1]!;
      i += 1;
    }
  }
  return { botId, title, content, ...(chatId ? { chatId } : {}) };
}

function runLarkCliCreate(
  profile: string,
  title: string,
  markdownContent: string,
): Promise<{
  documentId: string;
  url: string;
  permissionGrantStatus?: string;
}> {
  return new Promise((resolve, reject) => {
    const executable = resolveCliCommand("lark-cli");
    const child = spawn(
      executable.command,
      [
        ...executable.argsPrefix,
        "--profile",
        profile,
        "docs",
        "+create",
        "--as",
        "bot",
        "--doc-format",
        "markdown",
        "--title",
        title,
        "--content",
        "-",
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    // 子进程提前退出时 EPIPE 由 error/close 事件统一上报，避免未处理的 stream error 崩溃。
    child.stdin.on("error", () => {});
    child.stdin.end(markdownContent, "utf8");

    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `lark-cli 退出码 ${code}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as {
          ok?: boolean;
          data?: {
            document?: { document_id?: string; url?: string };
            permission_grant?: { status?: string };
          };
        };
        const doc = parsed.data?.document;
        if (!parsed.ok || !doc?.document_id || !doc?.url) {
          reject(new Error(`lark-cli docs +create 返回异常: ${stdout}`));
          return;
        }
        resolve({
          documentId: doc.document_id,
          url: doc.url,
          permissionGrantStatus: parsed.data?.permission_grant?.status,
        });
      } catch (error) {
        reject(
          new Error(`解析 lark-cli 输出失败: ${(error as Error).message}\n${stdout}`),
        );
      }
    });
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadLarkWatcherConfig();
  const creatorBot = config.bots.find((b) => b.id === args.botId);
  if (!creatorBot) {
    throw new Error(
      `找不到 Bot "${args.botId}"，可用项：${config.bots.map((b) => b.id).join(", ")}`,
    );
  }

  console.log(
    `[建档] 使用 Bot=${creatorBot.id} (profile=${creatorBot.larkProfile}) 创建飞书云文档...`,
  );
  const created = await runLarkCliCreate(
    creatorBot.larkProfile,
    args.title,
    args.content,
  );

  console.log(`[建档成功] URL: ${created.url}`);
  console.log(`[建档成功] document_id: ${created.documentId}`);
  console.log(
    `[用户授权] permission_grant=${created.permissionGrantStatus ?? "unknown"}`,
  );

  if (args.chatId) {
    const client = new Lark.Client({
      appId: creatorBot.appId,
      appSecret: creatorBot.appSecret,
    });
    const resp = await client.drive.v1.permissionMember.create({
      path: { token: created.documentId },
      params: { type: "docx", need_notification: false },
      data: {
        member_type: "openchat",
        member_id: args.chatId,
        perm: "edit",
      },
    });
    if (resp.code && resp.code !== 0) {
      console.warn(
        `[群授权失败] chat=${args.chatId}: ${resp.msg ?? resp.code}`,
      );
    } else {
      console.log(`[群授权成功] 已为群 ${args.chatId} 授予 edit 权限`);
    }
  } else {
    console.log(
      "[提示] 如需同篇文档同时 @ 其他机器人，请在飞书文档右上角「分享」里把团队群加为可编辑，或传 --chat-id <oc_xxx>。",
    );
  }
}

main().catch((error) => {
  console.error("[建档失败]", error instanceof Error ? error.message : error);
  process.exit(1);
});
