# dsh-conversation-history

让模型在**当前对话**里翻看**之前的对话**，并把值得长期保留的事实存进**跨会话记忆**。四个工具挂到每个 Agent 的工具作用域里：

| 工具 | 作用 |
| --- | --- |
| `history_list` | 按时间倒序列出最近的会话（标题、时间、cwd、live/persisted），默认排除当前会话 |
| `history_search` | 全文检索：不带 `session_id` 时跨会话检索并按会话分组（每组给最佳片段 + 匹配事件），带 `session_id` 时只在该会话内检索事件 |
| `history_read` | 把某个会话读成紧凑转录（用户消息 / 助手回复 / 工具调用 / 结果），超出预算时按 `tail` 截取最近或最早部分 |
| `memory` | 长期记忆：`remember`（写一条事实/账号/偏好/决策/坑）、`search`、`recall`、`list`、`adopt`（草稿转生效）、`forget`（软删除）、`status`（看条数与当前注入的摘录） |

## 长期记忆（0.2.0 新增）

- **存在哪**：`~/.dsh/memory/memories.json`（可用环境变量 `DSH_MEMORY_DIR` 改）。每次写入都是「临时文件 + rename」的原子替换，并保留 `memories.json.bak` 上一版；同一进程内的写操作串行化，不会丢更新。
- **记得什么**：稳定事实（账号/路径/偏好/环境怪癖）、决策与理由、踩过的坑。**不记密码**——`secretPolicy` 默认 `deny`，库里只有文本，模型也拿不到任何密钥。
- **自动进入上下文**：`systemPrompt.context` 注册了一个动态上下文块，每轮把「生效」记忆的精简摘录（默认 400 字符预算，按最近使用排序）注入提示词，模型不用调工具就知道自己记过什么；`draft` 状态不进摘录，采纳（`adopt`）后才生效。
- **去重**：同标题（大小写不敏感）或同正文的记录走「更新」而不是新增，避免同一件事存十遍。
- **可调项**：`autoRemember`（`off|draft|auto`，默认 `draft`）、`injectionBudget`（默认 400 字符）、`captureMinToolCalls`（默认 5）、`secretPolicy`（默认 `deny`）。0.2.0 起这些走代码默认值，0.3 计划通过插件 config 暴露。

## 实现要点

- 数据全部来自 harness 自带的 `sessionQuery`（SQLite 会话索引），**不解析 JSONL、不拼路径**；`sessionQuery.searchSessions` / `searchEvents` / `listSessions` / `listEvents` / `readTitle` 就是官方接口。
- 工具注册在 **每个 Agent 自己的 ctx** 里（`agent.ctx.isolate(...).plugin(...)`），因为 context 全局注册的工具对 Session 不可见。
- 会话标题优先取自索引（`sessionQuery.readTitle`），失败时回退到日志里的 `session/title` 事件，再回退到首条用户消息；结果按会话 id 缓存在进程内。
- `@deepseek-ai/dsh-tools` 的 `defineTool` 由 DSH 安装位置解析（profile 安装的 bundle 无法自己 resolve `@deepseek-ai/*`），因此沿用 `dshRequire()` 锚定 `@deepseek-ai/dsh-shell` 的写法。
- 记忆库是纯文件实现（`lib/memory-store.js`），不依赖任何内核服务：写入原子、并发串行、读写分离；注入侧只用 `systemPrompt.context({name, order, text: () => ...})`，拿不到 `systemPrompt` 时自动降级为「只保留工具」。

## 安装

三种装法，按需选一种：

```bash
# 1) 从 npm（推荐给使用者）
dsh plugin --profile desktop add dsh-conversation-history

# 2) 从本地压缩包（离线分发）
dsh plugin --profile desktop add file:/绝对/路径/dsh-conversation-history-0.2.0.tgz

# 3) 从本地目录（改代码时用，软链，改完重启生效）
dsh plugin --profile desktop add link:<本目录绝对路径>
```

也可以在 DeepSeek Harness 的插件面板里直接选目录/压缩包安装。启用后新对话（或刷新后的页面）里模型即可调用上面三个工具。

自己打包发布给别人：`npm pack --pack-destination ../dist`，详细流程见 [PUBLISH.md](./PUBLISH.md)。

> 停用请用 `enabled: false`，**不要** 对 `link:`/`file:` 目录安装的插件执行卸载——实测卸载会连带清空源目录。

## 设计取舍（对照市面方案）

调研到的都是给别的 agent 用的 MCP server（claude-historian-mcp、agent-history-mcp、agent-whisker、cc-session-search、ai-session-bridge、preflight…），它们的共性是「索引会话日志 + 暴露 search/read」。DSH 已经有索引好的 `sessionQuery` 服务，所以这里不重复造索引，只做一层薄工具封装——这也是能照搬的最小可用形态。

## License

MIT