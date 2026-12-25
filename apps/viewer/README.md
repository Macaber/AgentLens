# AgentLens Local Viewer（Claude Code · DeepSeek Harness · Antigravity · BocomCode · 本地 transcript）

M0 阶段的「先跑通」形态：**不接 Collector、不写 ClickHouse**，直接读本地落盘的会话记录（Claude Code + DeepSeek Harness），解析成 AgentLens 统一模型后在页面里可视化。

设计规格见 `docs/viewer-design-spec.md`（token、布局、三个视图的视觉编码）。

## 启动

需要 Node.js ≥ 22.18（推荐 26；Node 原生 TS 类型擦除 + `node:sqlite` + `zstd`）。

```bash
npm ci                 # 安装 typescript、@types/node
npm start              # 自动构建浏览器端，然后运行 server.ts
# 或
npm run build && node apps/viewer/server.ts --port 8787 --projects ~/.claude/projects

# 开发检查
npm run typecheck
npm test
```

打开 http://127.0.0.1:8787 。环境变量：`PORT`、`HOST`、`CLAUDE_PROJECTS_DIR`、`DSH_SESSIONS_DIR`（默认 `~/.dsh/sessions`）、`ANTIGRAVITY_DIR`（默认 `~/.gemini/antigravity`）、`BOCOMCODE_DATA_DIR`（默认 `~/.bocomcode/work/data`）。

## TypeScript 结构

- **Node 端**（`server.ts`、`lib/*.ts`、`test/*.test.ts`）由 Node 原生类型擦除直接运行，使用显式 `.ts` 扩展名导入，无需编译到 dist。
- **浏览器端**（`public/app.ts`、`public/call-stats.ts`、`public/time-filter.ts`、`public/theme.ts`、`public/types.ts`）由 `tsc -p tsconfig.browser.json` 编译到 `public/dist/`，不引入 bundler；`index.html` 通过 `/dist/app.js` 加载，`npm start` / `npm run dev` 会自动先构建。`public/dist/` 已被 gitignore，不提交构建产物。
- `public/types.ts` 是 Node 与浏览器共用的纯类型契约（统一 session/span、API 响应、前端状态与调用统计），Node 侧通过 `import type` 引用，不产生运行时依赖。
- `tsconfig.base.json` 开启严格模式（`strict`、`noUnusedLocals`、`noImplicitReturns`、`verbatimModuleSyntax`、`erasableSyntaxOnly` 等）；`npm run typecheck` 同时检查 Node 与浏览器两套配置。

## 三个视图

| 视图 | 看什么 |
|---|---|
| **Trace** | 执行时间线（Gantt）：Turn / LLM 调用 / 工具（Bash、读文件、改文件、搜索、子代理、Skill、MCP）/ 子代理 / compaction；层级缩进 + 参考线；**压缩空闲**（跳过 ≥1.5s 空档）；缩放、双击 Turn 聚焦、密度切换、筛选 chips；右侧详情抽屉（KPI + Token 构成 + 请求信息 + **输入（本次调用新增的消息）** + thinking/输出文本 + 本次发出的工具调用，长文本可展开）。 |
| **Context** | 每次主会话 LLM 调用的上下文窗口：跨调用堆叠柱（cache read / cache write / input，真实 usage）+ 模型上限/200k 参考线 + 压缩事件 + 峰值标注；单次调用构成（系统提示 / 工具定义 / 对话消息 估算比例，对话消息再按 tool_result(按工具) / thinking / text / tool_use / user 展开）；右侧固定开销（system、tools 列表、× 调用次数累计）与调用元数据。点击柱子 → 选中该 span，联动 Trace 与详情。 |
| **Content** | 内容地图：squarified treemap，一级 = 内容类别，`工具输出` 再按工具类别细分，**子代理内容**单列一类（再按 thinking / text / tool_use / tool_result / user 细分，明细行带 ⛓ 子代理名）；另有条形模式；区 B 固定开销单列（避免「系统提示只占 1%」的误读）；右侧该类别的明细列表，点击 → 选中 span。 |

交互：`1/2/3` 切视图，`Esc` 关详情，`←/→` 在 Context 调用间切换；深链 `#/s/<sessionId>?view=context&span=<spanId>`；appbar 可切换浅色 / 暗色主题、复制深链、下载 Trace Bundle。

## 主题（默认浅色 / 暗色可选）

- **默认浅色**：`index.html` 的 `<html data-theme="light">` 与 `styles.css` 的 `:root` 提供完整浅色 token；原暗色配色完整保留在 `:root[data-theme="dark"]`，外观与改造前一致。
- **切换入口**：appbar 右侧提供可见按钮 `#theme-toggle`（显示目标主题：`暗色` / `浅色`，含 `title` 与 `aria-label`），点击在 `light` / `dark` 间切换；无需重绘图表，全部组件与内联 SVG 通过 CSS 变量即时换色。
- **持久化**：选择写入 `localStorage` 的 `agentlens.theme`（值为 `light` 或 `dark`），刷新后恢复；缺失、非法值或存储不可用时回退 `light`，写入失败不影响当前页面切换。`<head>` 内联脚本在样式表加载前应用已存主题，避免首屏闪烁；`boot()` 再通过 `public/theme.ts` 读取并同步按钮状态。
- **覆盖范围**：三视图（Trace / Context / Content）、侧栏、详情抽屉、tooltip / toast 浮层、treemap、手写 SVG 图表、工具 / 内容 / token 类别色，以及 hover、selected、焦点环、边框、代码块、表格行线、网格线、斜纹和滚动条。`app.ts` 中 `TOOL_COLOR` / `CAT_COLOR` 改为 CSS 变量；treemap 色块使用 `color-mix(in srgb, var(--c-*) 18%, transparent)`（边框 45%），随主题自动适配。
- **对比度**：浅色 `--text-muted` / `--text-dim` 在白底、`--bg-3` 与 18% 着色 treemap 块上均保持 ≥4.5:1；类别色与 token 色在白底 ≥4.5:1（`--c-error` / `--c-attach` 在 `--bg-3` 约 4.3:1，仅用于图标 / 数据条而不用于正文）。堆叠条文字使用 `--stackbar-text`（浅色白字、暗色深字）。暗色沿用原有 token 与原有硬编码值（提取为组件专用 token），不改变默认暗色观感。
- **测试**：`test/theme.test.ts` 覆盖默认浅色、切换 / 校验 / 非法值回退、localStorage 读写与抛错容错、HTML 默认属性 / 首屏内联脚本 / 切换按钮，以及样式表的浅色默认 token 与暗色保留块。

## 数据来源

- 主会话：`~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`
- 子代理：`~/.claude/projects/<encoded-cwd>/<sessionId>/subagents/agent-<agentId>.jsonl`（+ `agent-<agentId>.meta.json`）
- 只读，不修改任何 transcript。

## 侧栏时间范围筛选

侧栏会话列表顶部提供紧凑预设切换：**全部 / 今天 / 近 7 天 / 近 30 天**（默认 `全部`），口径由 `public/time-filter.ts` 实现并有单元测试覆盖：

- **自然日边界按浏览器本地时区计算**（`new Date(y, m, d)` 的本地 00:00，不做 UTC 日期字符串切片）；区间为左闭右开 `[start, nextLocalMidnight)`。
  - `今天`：今天本地 00:00 至明天本地 00:00。
  - `近 7 天`：含今天及前 6 个本地自然日（共 7 天）；起始日为“7 天前”的 00:00 之前不计。
  - `近 30 天`：含今天及前 29 个本地自然日（共 30 天）；起始日为“30 天前”的 00:00 之前不计。
  - 跨月、跨年、闰年由本地日历日期构造自动处理。
- **会话时间口径**：筛选、列表显示、排序与项目分组统一使用会话的 `startedAt` 本地时间（`parseStartedAt`），避免 UTC 日期导致的跨日错位。
- **未知时间**：`startedAt` 缺失 / 空 / 非法时无法判断自然日；`全部` 视图保留这些会话，选择任意具体时间范围时排除。
- **联动更新**：时间筛选变化后，会话列表、`N 个会话 · M 个项目`、项目组计数、来源 chips 计数同步更新；无结果时显示明确空态（如「近 7 天」内没有会话 / 没有匹配搜索的会话）。主区域当前打开的会话内容不因侧栏筛选而切换。
- **持久化**：选择写入 `localStorage` 的 `agentlens.timeRange`，刷新后恢复；非法值或 localStorage 不可用时回退 `all`。

## 调用统计口径（Trace 摘要 / 调用分布）

统一从解析后的 `session.spans` 计算（含主会话与子代理树，每个可见的 tool span 只计一次），由 `public/call-stats.ts` 同时供服务端与前端使用（共享类型见 `public/types.ts`）：

- **Tool 调用（`toolCalls`）**：非 Skill 的 tool span 数量；与 Skill 互斥，不含 Skill。
- **Skill 调用（`skillCalls`）**：仅实际 Skill tool span（`toolCategory === 'skill'` 或 toolName 为 `Skill`/`skill`）计入 Skill activation；slash command、skill catalog/attachment 等不计入。
- **合计（`allCalls`）**：`toolCalls + skillCalls`，UI 中明确标注 `= Tool + Skill`。
- **工具分布（`byTool`）**：按真实 `toolName` 聚合非 Skill 工具；名称缺失/空白统一记为 `unknown`，不丢调用。Skill 不在 `byTool` 里，单独计数。
- 同一份 `callStats` 同时驱动 Trace 摘要卡片、调用分布条、筛选 chips（`工具` = 非 Skill，`Skill` = 单独计数）和时间线过滤，因此数字与时间线记录一致。
- **来源差异**：
  - Claude Code：`tool_use` block 的 `name`；缺失记 `unknown`；Skill 为 `Skill`；子代理来自 sidecar transcript。
  - OpenCode（BocomCode / opencode v2）：`session_part`（`type = 'tool'`）的 `data.name`；缺失原先是 `tool`，现统一为 `unknown`；`skill` / `skill_load` 归为 Skill；子会话按 `session_v2.parent_id` 合并。
  - Antigravity：protobuf step 的 `f5.4` call record 的 `name`；缺失记 `unknown`；当前解析器将名称包含 `skill` 的工具归为 Skill（口径比 Claude/dsh 更宽）；子会话按 `parent_conversation_id` 合并。
  - DeepSeek Harness（dsh）：`tool/call` 的 `name`；缺失记 `unknown`；`skill` 精确匹配归为 Skill；子会话按 `parentSession` 合并。
- 修复了子代理合并后 `stats.toolCalls` / `stats.llmCalls` / `stats.toolErrors` 仍只算主会话的问题；`turn.toolCount`（非 Skill）与 `turn.skillCount`（Skill）也从统一 spans 重算。

### 从本地数据里确认到的字段（2026-12-25，Claude Code 2.1.353）

| 我们需要的 | transcript 里的来源 |
|---|---|
| Turn | `user` 条目（非 `isMeta`、非 `tool_result`）；`<task-notification>` 记 background，`<command-name>` 记 slash command |
| LLM 调用 | `assistant` 条目按 `requestRef`（= `api-request.id`）分组；`message.usage.{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens_details.thinking_tokens}`；`message.model`、`stop_reason`、`thinkingDurationMs` |
| LLM 耗时 | `api-request.timestamp` → 该组最后一条 `assistant.timestamp` |
| 请求参数 | `api-request.params.{model, max_tokens, betas, thinking, output_config.effort}` |
| System prompt / Tools 定义 | `api-request-shape.shape.{system, tools}` → 字符数、block 数、工具列表 |
| 工具调用 | `tool_use` block + `call-started`（开始）+ `tool_result`（结束、is_error）+ `toolUseResult.stdout/stderr` + `permissionDecision` |
| 内容体量（估算） | assistant `thinking` / `text` / `tool_use.input` 长度、`tool_result` 内容长度、user prompt 长度、`attachment` 条目 |
| 子代理 | 子 transcript + `agent-*.meta.json`（agentType/name/description/model/spawnDepth） |
| Error / Compaction / Cost | `tool_result.is_error`；`system.compact_boundary`（`preTokens/postTokens`）；`cost-state`（totalCostUSD / modelUsage） |

**口径**：token 数来自 usage，是精确值；内容体量按 `字符数 ÷ 4` 估算（UI 一律带 `≈` 和斜纹）；「单次调用构成」里的对话消息是**该次调用之前累计的内容**（transcript 没有逐次上下文快照），比例按估算缩放后对齐到真实 prompt token。

> 这些是 Claude Code 的**内部格式**（官方文档也说 transcript 格式是 internal）。解析器对未知字段/类型宽容（跳过 + 不报错），版本升级后需回归验证。

## DeepSeek Harness（dsh）数据来源

- 会话：`~/.dsh/sessions/<encoded-cwd>/<sessionId>/session.v4.jsonl.zstd`（zstd 压缩的 JSONL，Node 内置 `zlib.zstdDecompressSync` 解压）
- 子代理：独立的 session 文件，首行 `session.parentSession` 指向父会话且 `origin: "subagent"`（`delegationDepth: 1`）；名字取自父会话的 `team/member` 或子会话的 `subagent/descriptor`。另有 `isSeeded: true` 的分支会话（`delegationDepth: 0`、无 `origin`）——它是被 seed 出来的独立会话，不算子代理，照常出现在列表里
- 适配器：`lib/dsh.ts`，输出与 Claude 解析器同一套 session 模型（`turns / spans / errors / subagents / contextShape / contentIndex`），侧栏带 `dsh` 标记

| 我们需要的 | dsh 事件里的来源 |
|---|---|
| Session 元信息 | `session`（id / createdAt / cwd / version / parentSession / delegationDepth） |
| Turn | `turn/start` + `turn/end`（`reason.kind: completed / error / aborted`）；prompt 取该 turn 内 `user/message` 中 `source.kind === 'user'` 的那条，没有则取第一条注入（记 background） |
| LLM 调用 | 每个 `step/start` → `step/end` 一步一次；`assistant/message` 的 `usage.{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}`；内容块 `reasoning` / `text` / `tool-call`；`stop_reason` 取 `stream` 里 `chunk.type === "finish"` 的 `reason.kind` |
| 模型 / 参数 | `request/context`（provider / model / contextWindow）、`model/selection`、`request/header.config`（model / maxTokens / reasoningEffort） |
| System prompt / Tools 定义 | 第一条 `system/message` 的 text blocks；`request/header.header.tools[]` |
| 工具调用 | `tool/call`（`arguments` 是 JSON 字符串）+ `tool/result`（`message.content` / `isError`）；耗时用 `job/registered` → `job/settled` 兜底 |
| 内容体量（估算） | assistant 各 block 字符数、tool result 文本长度、`user/message` 字符数、非 user 注入（runtime-context / skill-catalog / time-context …）记 attachment |
| Compaction | `compaction/start` → `compaction/end`，`compaction/summary` 字符数，`compaction/prune.shadowedTokenCount` |
| Error | `tool/result.isError`、`turn/end.reason.kind === 'error'`；`llm/retry` 只计数（`stats.llmRetries`），不算错误 |

**口径差异**：dsh 没有 `reasoningTokens`，所以「输出 tokens · thinking」里 thinking 显示 0（reasoning 文本仍在）；没有 cost 字段（成本显示 —）；没有逐次请求体的 blob，所以 LLM 详情的「输入（本次新增消息）」为空。

## Antigravity（Google Antigravity）数据来源

- 数据根：`~/.gemini/antigravity`（桌面版）和 `~/.gemini/antigravity-cli`（CLI，自动探测）
- 会话列表：每个根下的 `conversation_summaries.db`（conversation_id / title / preview / step_count / workspace_uris / agent_name / parent_conversation_id / nesting_depth / last_modified_time），**并直接扫描 `conversations/*.db`**——摘要表里没有的库也会列出来；0 步的空库跳过
- 每个会话：`conversations/<conversationId>.db`（SQLite：`steps` 表，`step_payload` / `metadata` / `error_details` 为 protobuf blob；`gen_metadata` 里有模型名；无摘要行时 workspace 从 `trajectory_metadata_blob` 里的 `file://` URI 取）
- 适配器：`lib/antigravity.ts`，自带一个无 schema 的 protobuf wire-format 解码器（Node 内置 `node:sqlite`），输出同一套 session 模型
- 子代理：`parent_conversation_id` 非空 + `agent_name` 非空（`nesting_depth: 1`），作为 subagent span 合并进父会话；列表里不单列

| 我们需要的 | 来源 |
|---|---|
| 会话元信息 | summaries 表的 title / workspace_uris（`file://` → cwd）/ last_modified_time |
| Turn | `step_type = 14`（用户消息：payload.f19.f2 是正文）；`step_type = 101`（后台通知）记为 background |
| LLM 调用 | `step_type = 15`：请求体 `payload.f20`（`.1` 文本、`.3` thinking、`.7` 工具调用），耗时取 envelope `f5.1` → `f5.8`，usage 取 `f5.9`（`2` 输入 / `3` 输出 / `5` cache read） |
| 工具调用 | 带 `f5.4`（callId / name / arguments JSON）的 step；结果文本取 body 子树里最长的一段可读文本 |
| 模型 | `gen_metadata` 里 `f1.f19`（例如 `gemini-3.8-flash`） |
| 内容体量（估算） | 用户消息、模型文本 / thinking、工具入参 / 输出字符数 |

**实现说明**：同时扫描桌面版与 CLI 数据根，摘要表缺失但有步骤的库也会列入；旧版加密/非 protobuf 备份（`~/.gemini/antigravity-backup/conversations/*.pb`）无法解析，不纳入。

**口径差异**：没有请求形状（system prompt / tools 定义）可读 → `contextShape = null`，Context 视图的「单次调用构成」会显示占位说明（图表本身仍按真实 usage 画）；`reasoning` tokens 没有可靠字段，记 0；无 cost。`step_type` 里除了 14 / 15 / 101 之外的都是工具执行步骤，按工具调用处理。

## BocomCode（opencode v2 改造）数据来源

- 数据目录：`~/.bocomcode/work/data/`，主库 `bocom-agent.db`（SQLite，纯 JSON 文本列）
  - `session_v2`：会话（id / parent_id / directory / title / version / agent / model / cost / tokens_input|output|reasoning|cache_read|cache_write / time_created / time_updated）
  - `session_message`：消息（`user` / `assistant` / `synthetic` / `system` / `idle` / `model-switched` / `agent-switched`）
  - `session_part`：挂在消息上的 part（`reasoning` / `text` / `tool`）
- 适配器：`lib/bocomcode.ts`，输出同一套 session 模型；侧栏标记 `bocomcode`

| 我们需要的 | 来源 |
|---|---|
| Turn | `session_message.type = 'user'`（`data.text`）；`synthetic`（`metadata.source` 为 `shell` / `subagent` 的后台通知）记 background |
| LLM 调用 | `type = 'assistant'` 一条消息 = 一次调用；耗时 `data.time.created` → `completed`；tokens 直接取 `data.tokens.{input, output, reasoning, cache.read, cache.write}`；`finish` 记 stop_reason |
| 模型 | `data.model.{id, providerID}`（会话级在 `session_v2.model` JSON 里） |
| 内容 | 该消息的 `session_part`：`reasoning` 文本、`text` 文本、`tool` part |
| 工具调用 | `type = 'tool'` 的 part：`data.name`、`data.state.input`、`data.state.content`（输出文本）、`data.state.status = 'error'` + `data.state.error`、`data.time.created` → `completed` |
| 子代理 | `session_v2.parent_id` 指向父会话；子会话作为 subagent span 合并，名字取子会话的 `agent`（explore / general） |
| Cost | `session_v2.cost` |

**口径差异**：没有 system prompt / tools 形状可读 → `contextShape = null`（Context 视图的「单次调用构成」显示占位说明）；`reasoning` tokens 直接来自 `data.tokens.reasoning`，但 thinking 文本在 part 里，两者不混算；`idle` / `model-switched` / `agent-switched` 不算 turn。

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 存活 + 当前 projects 目录 |
| GET | `/api/sessions` | 会话摘要列表 |
| GET | `/api/session/:id` | 归一化会话：`turns / spans / subagents / errors / tokens / cost / contextShape / contentIndex` |
| GET | `/api/session/:id/bundle` | 符合 `schemas/trace.schema.json` 的 Trace Bundle（ajv 校验通过） |

`/api/session/:id` 新增字段：

- `callStats`: `{ toolCalls, skillCalls, allCalls, byTool[{ name, count }] }`（见「调用统计口径」；`toolCalls` 不含 Skill，`allCalls = toolCalls + skillCalls`，缺失名称归入 `unknown`）
- `contextShape`: `{ shapeHash, systemChars, systemBlocks[{chars,preview}], tools[{name,chars,descChars}], toolsChars, toolsCount }`
- `contentIndex`: `[{ spanId, category: user|thinking|text|tool_use|tool_result|attachment, subcategory, chars, ts, label }]`
- LLM span `detail` 增加 `maxTokens / betas / thinkingChars / textChars / toolUseChars`；tool span `detail` 增加 `inputChars / outputChars`。
- `stats` 增加 `skillCalls / allCalls`，`stats.toolCalls` 为非 Skill 工具调用（含子代理树）；`turns[]` 增加 `skillCount`，`turn.toolCount` 为非 Skill 工具调用。
- `/api/session/:id/bundle` 的 `trace` / `turns` 增加 `skill_calls_count`、`all_calls_count`；`tool_calls_count` 为非 Skill 工具调用。

## 文件

```
apps/viewer/
├── server.ts                  # 零依赖 HTTP server（静态页 + JSON API；Node 原生 TS 运行）
├── lib/transcript.ts          # Claude Code transcript 解析 + 归一化 + Trace Bundle 导出
├── lib/dsh.ts                 # DeepSeek Harness session 解析（映射到同一套 session 模型）
├── lib/antigravity.ts         # Antigravity conversation 解析（SQLite + protobuf wire 解码）
├── lib/bocomcode.ts           # BocomCode 解析（SQLite JSON，opencode v2 结构）
├── public/types.ts            # Node/浏览器共享类型契约（仅类型）
├── public/call-stats.ts       # 调用统计口径（浏览器 + Node 共用）
├── public/time-filter.ts      # 会话时间范围预设与本地自然日边界（浏览器 + 测试共用）
├── public/theme.ts            # 主题默认值、切换与 localStorage 持久化（浏览器 + 测试共用）
├── public/{index.html,styles.css}
├── public/app.ts              # 单页前端源码（零框架）
├── public/dist/               # tsc 编译产物（gitignored，npm run build 生成）
└── test/*.test.ts             # node:test 解析/统计测试（合成 fixture，不读取用户会话）
```

测试与检查：`npm run typecheck`、`npm test`（Node ≥ 22.18，使用内置 `node:test` 与 `node:sqlite`；测试数据在系统临时目录生成，不提交任何 trace/data；包含解析、调用统计、时间范围与主题偏好测试）；CI 见仓库根目录 `.github/workflows/ci.yml`。

## 已知限制 / 下一步

- 只读 Claude Code；OpenCode 插件方案见 `docs/AgentLens-开发方案.md` §4.3。
- 会话列表每次请求实时解析（按 mtime 缓存）；会话很多时再加落盘索引。
- 侧栏层级：顶部时间范围预设（全部 / 今天 / 近 7 天 / 近 30 天，本地自然日边界，`localStorage` 持久化）与来源筛选 chips（全部 / claude / dsh / antigravity / bocomcode，按当前时间范围计数）→ 按项目文件夹分组（可折叠，组按最近会话时间排序）→ 组内会话按开始时间排序（右上按钮切 最新在前 / 最早在前），每个会话带来源标记：`claude`（紫）/ `dsh`（粉）/ `antigravity`（蓝）/ `bocomcode`（青）。
- 主题目前为浅色 / 暗色两态（不跟随系统 `prefers-color-scheme`，默认浅色）；首屏主题由内联脚本同步，若浏览器禁用脚本则保持默认浅色。
- Antigravity 冷启动要解全部 SQLite 库（耗时随本地会话数增长），之后按 mtime 缓存——以后可以落盘索引。
- Context / Content 的「内容构成」是字符估算，不是逐次上下文快照。
- LLM span 的 `detail.inputTail` 来自 `api-request.tail` → `api-request-blob`：只含**这次请求新增的消息**（不是完整 prompt），每条消息的 block 预览截到 800 字符、每次最多 8 条。部分 blob 没有落盘（实测约 1/4～1/3 的 tail 引用找不到对应 blob），这些计入 `missing`，UI 里会标出来。
- 子代理与父级关联用「父 transcript 中出现 agentId」+「按时间归属当前 turn」兜底；普通 Agent/Task 工具调用应能直接挂到 tool span，需在更多会话上验证。
- 子代理内容已计入 Content Map（单列「子代理内容」一类，条目带 `agentId / agentName`）；子代理内部的 attachment 条目仍未计入。
