<p align="center">
  <img src="./assets/banner.svg" alt="Lark Doc Watcher — Comment @bot in Lark Docs, Watch AI Rewrite It Live" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Lark_SDK-WebSocket_Long_Conn-00D6B9?style=flat-square&logoColor=white" alt="Lark WebSocket" />
  <img src="https://img.shields.io/badge/Engines-Claude%20%7C%20Codex%20%7C%20Agy%20%7C%20Pi-7C4DFF?style=flat-square" alt="Multi-Engine AI" />
  <img src="https://img.shields.io/badge/License-MIT-0EA5E9?style=flat-square" alt="MIT License" />
</p>

<p align="center">
  <strong>把你的 AI 研发团队直接搬进 Lark / 飞书云文档的评论区。</strong><br />
  选中一段文字 → 评论 <code>@PM 简化成两条要点</code> → 毫秒级触发 → 原地无损改写文档并回写评论。
</p>

---

## ✨ 为什么做它？

传统用 AI 改文档，你得：**复制原文 → 切到聊天窗 → 贴背景 → 拿结果 → 贴回文档 → 重调排版**。

用 **Lark Doc Watcher**，整条链路被压扁成 **1 个动作**：

| 维度 | 传统复制粘贴流 | **Lark Doc Watcher** |
| :--- | :--- | :--- |
| **触发方式** | 手动复制粘贴上下文 | 直接在飞书文档**划词评论 `@PM` / `@助理` / `@FE` / `@QA`** |
| **实时性** | 人工来回切换 | 飞书官方 **WebSocket 长连接**，**0 轮询、0 公网 IP、0 限流** |
| **文档改写** | 覆盖整段易毁格式/图片 | 基于 `content_anchor_id` + `lark-cli docs +update` **精准块级改写**，保护图片与评论 |
| **反馈体验** | 干等无状态 | 收到评论自动挂原生 **`Typing`（输入中）表情** → 改完自动**评论回复改动摘要** → 摘表情 |
| **多轮上下文** | 每次重新喂背景 | 按 `(角色, 文档)` **持久化 CLI 会话**，同文档追评自动续聊，会话失效自动自愈重建 |

---

## ⚡ 核心特性

- **多角色独立路由（参照 Agent-OS 团队模型）**：一个进程同时托管多台飞书 Bot（如 `PM`、`助理`、`FE`、`QA`），各自拥有独立职责、系统提示词、工作目录与执行引擎（`claude` / `codex` / `agy` / `pi`）。
- **深度评论上下文还原**：
  - 绕过飞书新版划词局部评论 `fileComment.get` 404 (`1069307`) 坑，优先通过 `fileComment.list` + 长楼层自动 `fileCommentReply.list` 分页拉取完整对话；
  - 自动提取**划词引用原文 (`quote`)**、**正文锚点 ID (`content_anchor_id`)**、**配图列表 (`image_list`)**，并在对话历史中清晰标注 `[用户]` vs `[你/机器人]`。
- **超长回复自动分段**：超过飞书单条评论 1000 字上限时，自动按段落/换行/句末标点切分，附带 `[1/N]` 序号逐条回复，不静默截断丢内容。
- **工程级可靠性**：
  - **防死循环**：严格过滤 `senderOpenId === selfOpenId` 自触发事件 + 有界事件去重持久化；
  - **并发安全**：按 `(botId, fileToken)` 串行排队，避免同文档并发写冲突；
  - **原子落盘**：Zod 校验 + `tmp + rename` 原子写入状态文件；
  - **Windows 原生无 shell 调度**：自动解析 `claude.exe` / 独立版 `codex.exe` / `pi` / `lark-cli` 真实入口，全程 `shell: false` + UTF-8 `stdin` 传递长上下文，彻底绕过 Windows 32KB 命令行限制。

---

## 🧭 工作流架构

```mermaid
flowchart LR
  A["📝 飞书文档划词评论\n@PM / @助理 / @FE / @QA"] -->|"WS 长连接\ndrive.notice.comment_add_v1"| B["⚡ LarkDocBot\n过滤自触发 + 挂 Typing 表情"]
  B --> C["🔍 上下文聚合\nquote + content_anchor_id\n全楼层回复 + 文档正文"]
  C --> D["🧠 多引擎 CLI Runner\nClaude / Codex / Agy / Pi\n(同文档同角色续聊)"]
  D -->|"需改正文"| E["✍️ lark-cli docs +update\n精准块替换 / 行内替换"]
  D -->|"最终总结/回答"| F["💬 分段回复评论\n自动拆条 + 移除 Typing"]
```

---

## 🚀 3 分钟快速上手

### 前置条件

1. **Node.js >= 22**
2. 至少安装一个受支持的本地 AI CLI：`claude`（Claude Code）、`codex`、`agy` 或 `pi`（Pi Coding Agent）
3. 安装并登录 [`lark-cli`](https://open.feishu.cn/)（用于 AI 精准改写飞书文档）
4. 在[飞书开放平台](https://open.feishu.cn/app)创建自建应用：
   - 开启**机器人**能力
   - **事件与回调** → 选择**使用长连接接收事件** → 添加 `drive.notice.comment_add_v1`
   - **权限管理**开通：`docx:document`、`docs:document.comment:read`、`docs:document.comment:create`、`docs:document.comment:update`
   - 发布应用版本使权限生效

### 安装与配置

```bash
git clone https://github.com/v833/lark-doc-watcher.git
cd lark-doc-watcher
npm install

cp .env.example .env
cp config/bots.example.json config/bots.json
```

1. 在 `.env` 中填入对应角色的 `FEISHU_*_APP_ID` / `FEISHU_*_APP_SECRET`（也可通过 `ENV_FALLBACK_PATH` 复用已有的 `.env` 文件）。
2. 在 `config/bots.json` 中按需调整角色名称、触发引擎（`claude` / `codex` / `agy` / `pi`）、工作目录与提示词。

### 使用 Pi（可选）

1. 安装 `npm install -g @mariozechner/pi-coding-agent`（已安装可跳过，测试版本 0.73.1）。运行 `pi`，用 `/login` 和 `/model` 配好默认模型，或使用 Pi 已有的 API 配置。
2. 在 `config/bots.json` 中找到要切换的 Bot（如 `id` 为 `product`），将其 `"engine": "claude"` 改为 `"engine": "pi"`，然后重启监听器。`cli.engine` 仅对没有单独指定 `engine` 的 Bot 生效。
3. 在可信的测试文档中 @ 该机器人。建议用 `allowedFileTokens` 限定可处理的文档；文档和评论内容会发送给所选模型。

Pi 以非交互模式运行，不加载个人扩展、技能和项目上下文文件。仅开放随项目加载的 `lark_doc` 工具，使用该 Bot 的 `larkProfile` 和 `--as bot` 读取或局部编辑触发评论的文档。支持行内替换和文本块替换、插入、删除，不开放通用 Shell、本地文件工具、图片下载或全文覆盖。无需在 Pi 中另装插件。

默认将 Pi 会话存到 `statePath` 同级的 `pi-sessions/`（默认 `data/pi-sessions/`），包含文档上下文，请勿提交或共享。按机器人和文档分别续聊，不覆盖其他引擎的会话。设 `"reuseSession": false` 后，新请求使用 `--no-session`，不会删除既有记录。

### 启动监听

```bash
# 生产构建并启动
npm run build
npm start

# 开发热重载（修改 .env 或 config/bots.json 自动重启）
npm run dev
```

### 一键创建可 `@机器人` 的测试文档

> 提示：飞书个人新建的文档默认不能直接 `@机器人`，需由机器人 `--as bot` 创建，或在文档右上角「分享」把机器人所在群加为「可编辑」。

```bash
# 使用 product Bot 创建示例测试文档（自动为当前用户授予 full_access）
npm run create-doc -- --bot product --title "Lark AI 评论协作测试页"

# 可选：同时将整个团队群授予编辑权限，解锁群内全部 Bot 同屏协作
npm run create-doc -- --bot product --title "团队方案评审" --chat-id oc_xxxxxxxx
```

打开生成的链接 → 划选一段正文 → 评论 **`@PM 简化这段话，提炼成 2 条要点`** → 看着文档被实时改写并自动回复评论。

---

## 📁 项目结构

```text
lark-doc-watcher/
├── assets/
│   ├── icon.svg                    # 品牌矢量图标 (512×512)
│   └── banner.svg                  # README Hero 横幅 (1200×380)
├── config/
│   └── bots.example.json           # 多角色 Bot 注册表模板
└── src/
    ├── index.ts                    # 多 Bot 启动入口与优雅退出
    ├── config.ts                   # Zod 配置校验与回退 .env 加载
    ├── lark/
    │   ├── types.ts                # 飞书文档与评论领域模型
    │   ├── comment-parse.ts        # 评论解析、分段、URL 构造等纯函数
    │   ├── comment-api.ts          # 评论/回复/文档 REST 访问与 Typing 表情
    │   └── bot.ts                  # WS 长连接生命周期与 Bot 组装
    ├── core/
    │   ├── comment-handler.ts      # 事件去重、自触发过滤、串行队列、会话续聊与自愈
    │   ├── prompt-builder.ts       # 角色 + 锚点 + 说话人 + lark-cli 精确编辑速查组装
    │   └── state-store.ts          # 原子落盘状态与会话持久化
    ├── cli/
    │   ├── runner.ts               # 无 shell 安全进程调度、stdin 传参、超时与断流重试
    │   ├── command-resolver.ts     # Windows .exe / .cmd / node 入口解析
    │   ├── process-tree.ts         # 跨平台进程树安全清理
    │   ├── claude-adapter.ts       # Claude Code stream-json 适配
    │   ├── codex-adapter.ts        # Codex JSONL 适配
    │   ├── agy-adapter.ts          # Antigravity CLI 适配
    │   ├── pi-adapter.ts           # Pi JSONL 与会话续聊
    │   └── pi-doc-tool.ts          # Pi 专用的当前文档读写工具
    └── scripts/
        └── create-doc.ts           # 一键建档与群授权脚手架
```

---

## 🧪 开发与验证

```bash
npm run typecheck   # TypeScript 严格类型检查
npm test            # 运行全部单元测试（node:test）
npm run build       # 编译输出至 dist/
```

## 📄 License

[MIT](./LICENSE) © 2026 [v833](https://github.com/v833)
