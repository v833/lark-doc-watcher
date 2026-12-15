/**
 * Windows CLI 入口解析（参照 agent-os src/cli/command-resolver.ts）：
 * 绕过 npm 的 .cmd/.ps1 包装脚本，直接定位真实的 .exe 或 Node 入口脚本，
 * 始终保持 spawn(..., { shell: false }) 防止提示词注入。
 */
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface ResolvedCliCommand {
  command: string;
  argsPrefix: string[];
}

interface WindowsCliDefinition {
  windowsPackageEntry: string[];
  windowsPackageEntryType: "node" | "executable";
}

const WINDOWS_CLI_DEFINITIONS: Record<string, WindowsCliDefinition[]> = {
  claude: [
    {
      windowsPackageEntry: [
        "node_modules",
        "@anthropic-ai",
        "claude-code",
        "bin",
        "claude.exe",
      ],
      windowsPackageEntryType: "executable",
    },
    {
      windowsPackageEntry: [
        "node_modules",
        "@anthropic-ai",
        "claude-code",
        "node_modules",
        "@anthropic-ai",
        "claude-code-win32-x64",
        "claude.exe",
      ],
      windowsPackageEntryType: "executable",
    },
    {
      windowsPackageEntry: [
        "node_modules",
        "@anthropic-ai",
        "claude-code",
        "cli-wrapper.cjs",
      ],
      windowsPackageEntryType: "node",
    },
  ],
  codex: [
    {
      windowsPackageEntry: [
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      ],
      windowsPackageEntryType: "node",
    },
  ],
  pi: [
    {
      windowsPackageEntry: [
        "node_modules",
        "@mariozechner",
        "pi-coding-agent",
        "dist",
        "cli.js",
      ],
      windowsPackageEntryType: "node",
    },
  ],
  "lark-cli": [
    {
      windowsPackageEntry: [
        "node_modules",
        "@larksuite",
        "cli",
        "scripts",
        "run.js",
      ],
      windowsPackageEntryType: "node",
    },
  ],
};

function pathDirectories(): string[] {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

function resolveFromCmdWrapper(
  directories: readonly string[],
  command: string,
): string | undefined {
  for (const dir of directories) {
    const cmdPath = join(dir, `${command}.cmd`);
    if (!existsSync(cmdPath)) continue;
    try {
      const content = readFileSync(cmdPath, "utf8");
      // 匹配 .cmd 包装器中引用的真实 .exe 绝对路径（如 Codex 官方独立安装器）。
      const match = /"([A-Za-z]:\\[^"\r\n]+?\.exe)"/i.exec(content);
      if (match?.[1] && existsSync(match[1])) {
        return match[1];
      }
    } catch {
      // 忽略无法读取的 .cmd 文件，继续向后回退。
    }
  }
  return undefined;
}

export function resolveCliCommand(command: string): ResolvedCliCommand {
  if (process.platform !== "win32") return { command, argsPrefix: [] };
  if (command.includes("/") || command.includes("\\")) {
    return { command, argsPrefix: [] };
  }

  const directories = pathDirectories();
  const definitions = WINDOWS_CLI_DEFINITIONS[command];
  if (definitions) {
    for (const def of definitions) {
      for (const dir of directories) {
        const candidate = join(dir, ...def.windowsPackageEntry);
        if (!existsSync(candidate)) continue;
        if (def.windowsPackageEntryType === "node") {
          return { command: process.execPath, argsPrefix: [candidate] };
        }
        return { command: candidate, argsPrefix: [] };
      }
    }
  }

  // 检查 Codex 等独立安装器的常见用户目录位置。
  if (command === "codex" && process.env.LOCALAPPDATA) {
    const standaloneCodex = join(
      process.env.LOCALAPPDATA,
      "Programs",
      "OpenAI",
      "Codex",
      "bin",
      "codex.exe",
    );
    if (existsSync(standaloneCodex)) {
      return { command: standaloneCodex, argsPrefix: [] };
    }
  }

  for (const dir of directories) {
    const exe = join(dir, `${command}.exe`);
    if (existsSync(exe)) return { command: exe, argsPrefix: [] };
  }

  const wrappedExe = resolveFromCmdWrapper(directories, command);
  if (wrappedExe) {
    return { command: wrappedExe, argsPrefix: [] };
  }

  return { command: `${command}.exe`, argsPrefix: [] };
}
