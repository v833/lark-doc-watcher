# Lark Doc Watcher · 飞书文档评论助理

在飞书文档评论中 @ 助理，直接在原评论楼里问问题、追问或润色选中的文字。新示例配置只需要一个机器人，按评论楼续聊，默认只回复。

- @文档助理 这里说的“工作日”包括周末吗？
- @文档助理 把这段改得更容易懂。
- @文档助理 再短一点，保留生效日期。

[产品规划和验收场景](PRODUCT.md) · [单助理配置示例](config/bots.example.json)

## 开始使用

1. 安装 Node.js 22.13 或更高版本，安装并登录一个 AI CLI。示例使用 Claude Code，也可选择 `codex`、`agy` 或 `pi`。Pi 的 `lark_doc` 只读工具需要 `lark-cli` 和对应的 `larkProfile`。
2. 在[飞书开放平台](https://open.feishu.cn/app)启用自建应用的机器人能力，使用长连接订阅 `drive.notice.comment_add_v1`。开通文档读取、评论读取与回复、评论表情所需权限并发布应用。让机器人能访问目标文档。启用正文写入还需要文档编辑权限。
3. 首次安装时复制 `.env.example` 为 `.env`，填写 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。复制 `config/bots.example.json` 为 `config/bots.json`。已有配置请保留原文件。
4. 在仓库根目录运行以下命令。`--check` 为离线自检，最后一行启动实际监听。

```bash
npm ci
npm run build
npm start -- --check
npm start
```

在有访问权限的 Docx 测试文档里划选一段文字，评论并 @ 助理。后续追问也需要 @ 助理。长连接无需公网回调，飞书 REST 请求仍有限流。评论、划词和正文会交给所选模型，建议用 `allowedFileTokens` 限制可处理的文档。

## 助理依据什么回答

- 有划词时优先提供选中位置的前后文。长文档还会按问题中的中文相邻字和英文词选择相关片段。遇到重复文字会尝试用锚点区分。成功后只用对应段落作答，仍无法定位时会请你扩大选区。划词修改只允许提交选区对应的单个普通文本块。
- 助理只参考触发楼层及之前的评论。只有图片或提问对象不明时，会请你补充文字。
- 模型通过 `source` 返回的短引文，会逐条核对是否连续出现在本次正文片段里。核对不通过会请你重新划选。这项检查只验证文字出处，无法验证推论是否准确。
- 读取正文失败时，有划词就仅依据评论和划词答复，标明读取限制，并暂停该次续聊和编辑。没有划词会提示检查阅读权限。空正文另行提示。

## 回复与修改

| `editMode` | 行为 |
|---|---|
| `suggest` | 新示例使用此模式。只回复，改写建议可直接复制。 |
| `approval` | 先在评论中显示原文和拟改内容。原发起人确认后才写入。 |
| `direct` | 收到编辑计划后，核对目标和版本，提交并回读核实。 |

**旧配置兼容**　未填写 `editMode` 时保留原来的 `direct`，未填写 `session.scope` 时按 `document` 续聊。若希望旧机器人仅回复本楼，请显式设置 `"editMode": "suggest"` 和 `"session": { "scope": "thread" }`。多个已有机器人仍可独立使用。旧角色提示词里要求模型直接写文档的指令应移除，正文修改由监听器通过飞书 SDK 执行。

即使启用了修改，程序也会用关键词筛选编辑请求。常见问句、仅征求建议或没有明确编辑动作的评论按只回复处理。若需要修改，请使用“把这段改为……”等明确表述。关键词判断有局限，要求绝不改正文时请使用 `suggest`。

启用修改后，使用评论里的完整任务 ID，在原楼 @ 同一机器人。部分采纳会结束原预览。

```text
@文档助理 确认 <预览ID>
@文档助理 确认 <预览ID> 1,3
@文档助理 取消 <预览ID>
@文档助理 撤销 <写入任务ID>
```

只有 `docx` 提供正文快照和受控修改。每次最多替换 20 个普通文本块。含链接、复杂样式或评论标记的块可能无法自动修改。若原文改变则停止，若只有版本变化则重新确认，撤销同样需要核对版本。其他可配置资源只提供评论上下文。

## 常用配置

- `--config`、`WATCHER_CONFIG_PATH`、`config/bots.json` 按顺序选择配置文件。相对路径基于工作目录。环境变量优先于 `.env` 和回退文件 `envFallbackPath`。
- `allowedFileTokens` 为空时允许所有已授权且符合 `fileTypes` 的文档。只处理 @ 事件，忽略机器人自己的评论。
- `session.scope` 支持 `thread`、`document`、`user-document` 和 `none`。`ttlHours` 默认 72，`maxTurns` 默认 30。`reuseSession: false` 全局禁用续聊。
- 可按机器人设置 `engine`、`model`、`thinking`、`cwd` 和 `timeoutMs`。超时优先级为机器人配置、`CLI_TIMEOUT_MS`、`cli.timeoutMs`，默认 300000 毫秒。
- 同一文档串行，不同文档默认最多并行 4 个任务，每个机器人最多 2 个。可通过 `scheduler.maxConcurrency`、`maxConcurrencyPerBot`、`maxQueueSize` 和 `queueTimeoutMs` 调整，默认队列容量 200，排队超时 600000 毫秒。

## 升级和回复恢复

每份状态库运行一个监听进程。升级前停服并备份 `data/`。原 `statePath` 指向 v2 JSON 时，首启或执行 `npm run manage -- migrate` 会备份原文件，导入同名 SQLite 库并核对数量。无法确认引擎的旧会话隔离保存。已有 SQLite 中的旧扩展数据不会主动删除。回滚时先停服，保留整个新数据目录，恢复旧版本和 JSON 备份，核对升级后的回复与写入记录。

任务先持久化再排队。服务重启会恢复待处理的评论，已确认的分段不会重发。明确拒绝的分段可在重启或重投时补发。写入结果未知时先回读，无法判定的写入、回复和中断的 AI 调用交人工核实。已完成事件去重保留最近 2000 条。请保护状态库、备份和 CLI 会话文件。

```bash
npm run manage -- status
npm run manage -- show <任务ID>
```

人工更改前先停服并核对飞书远端结果。使用 `npm run manage -- <操作> <任务ID> --confirmed`，然后重新启动服务。

| 操作 | 适用情况 |
|---|---|
| `sent` / `unsent` | 人工确认待核实分段已发送或未发送 |
| `retry` | 明确拒绝的回复已达重试上限，重新允许补发 |
| `verify` | 再次回读检查文档修改 |
| `unwritten` | 无编辑计划和待发分段，且已确认没有写入，允许重跑 |
| `close` | 人工处理完毕或停止跟进 |

## 开发验证

`npm run dev` 用于开发。提交前执行 `npm run typecheck`、`npm test`、`npm run build`。测试使用模拟 SDK 和本地子进程，不连接真实飞书。生产环境部署 `dist/`、配置及包清单后可用 `npm ci --omit=dev` 安装运行依赖。

[MIT](LICENSE) © v833
