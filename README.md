# AgentLens

AgentLens 是面向 Coding Agent 的本地优先可观测项目。当前仓库**实际可用**的部分是 `apps/viewer`：一个只读、本地启动的会话 Viewer，直接读取本机已有的会话记录，并用 **Trace / Context / Content** 三个视图查看一次会话的执行过程、上下文消耗和内容分布。

评测、CI 门禁、OTel/ClickHouse 后端、Go 后端和 AI 诊断目前都**未实现**，只存在于规划文档或 Schema 草案中；具体见文末 [Roadmap / TODO](#roadmap--todo均未实现)。

> **English overview:** AgentLens is a local-first observability project for coding agents. The repository currently ships a read-only local viewer that reads existing session records from Claude Code, DeepSeek Harness, Google Antigravity, and BocomCode (an opencode v2 fork) and visualizes them in Trace, Context, and Content views. Evaluation runners, CI gates, an OTel/ClickHouse backend, a Go backend, and AI-based diagnosis are planned but not implemented.

## 当前状态速览

| 能力 | 状态 |
|---|---|
| 本地 Viewer（Trace / Context / Content 三视图） | **已实现**，见 `apps/viewer/` |
| 主题（默认浅色 / 可切换保留的暗色） | **已实现**：appbar 切换按钮，选择持久化到 `localStorage`，刷新保持 |
| 本地数据源：Claude Code / DeepSeek Harness / Antigravity / BocomCode | **已实现**，统一映射到同一套 session 模型 |
| 本地 HTTP API 与 Trace Bundle 导出 | **已实现**；Bundle 导出存在来源映射限制，见下文 |
| Trace / Dataset JSON Schema | **已提供**（`schemas/`），仅数据结构定义 |
| OTel Collector、ClickHouse、normalizer、CLI、OpenCode 插件 | **未实现**，见 `docs/AgentLens-开发方案.md` 方案 |
| Eval Runner、graders、A/B、回归门禁、CI 工作流 | **未实现**；当前只有 dataset Schema 与方案 |
| AI 诊断 / 根因分析 / 自动修复 | **未实现** |
| Go 后端 / 单二进制分发 | **未实现** |
| 自动化测试与类型检查 | **已提供**：解析/调用统计/时间范围/主题偏好测试（`npm test`，基于 `node:test`）、严格 TypeScript 类型检查（`npm run typecheck`）与 GitHub Actions CI（`.github/workflows/ci.yml`） |

## 快速开始（本地 Viewer）

### 运行要求

- Viewer 运行时只使用 Node.js 内置模块（`node:http`、`node:fs`、`node:sqlite`、`node:zlib` 等），**没有第三方运行时依赖，前端也没有框架或 bundler**。
- 需要 Node.js **≥ 22.18**（推荐 Node 26）：Node 端直接利用原生 TypeScript 类型擦除运行 `.ts`；需要 `node:sqlite` 与 `zlib.zstdDecompressSync`。`package.json` 通过 `engines` 声明了版本要求。
- 开发依赖只有 `typescript` 与 `@types/node`。浏览器端由 `tsc`（`npm run build`）编译到 `apps/viewer/public/dist/`，该目录不提交；`npm start` / `npm run dev` 会自动先构建。
- 启动后访问 <http://127.0.0.1:8787>。

### 启动命令

```bash
npm ci                 # 安装 devDependencies（typescript、@types/node）

# 自动编译浏览器端并启动（等价于 npm run dev）
npm start

# 或分步运行
npm run build          # 浏览器端编译到 apps/viewer/public/dist/
node apps/viewer/server.ts --port 8787 --projects ~/.claude/projects

# 类型检查与测试（测试使用合成 fixture，不读取用户会话）
npm run typecheck
npm test
```

常用参数与环境变量如下；命令行参数会覆盖对应环境变量。

| 参数 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `--port` | `PORT` | `8787` | HTTP 监听端口 |
| `--host` | `HOST` | `127.0.0.1` | HTTP 监听地址；默认只监听本机回环地址 |
| `--projects` | `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Claude Code 会话目录 |
| `--dsh` | `DSH_SESSIONS_DIR` | `~/.dsh/sessions` | DeepSeek Harness 会话目录 |
| `--antigravity` | `ANTIGRAVITY_DIR` | `~/.gemini/antigravity` | Antigravity 数据根；若同级存在 `antigravity-cli` 会自动探测 |
| `--bocomcode` | `BOCOMCODE_DATA_DIR` | `~/.bocomcode/work/data` | BocomCode 数据目录（含 `bocom-agent.db`） |

会话列表在请求时按来源实时扫描，并以文件 `mtime`/大小做内存缓存；点击侧栏「重新扫描」可重新读取。Viewer 不会写入源会话文件，也不会创建数据库。

> 字段核对记录见 [`apps/viewer/README.md`](apps/viewer/README.md)。其中 Claude Code 的映射记录基于 2026-12-25 的 Claude Code 2.1.353 本地数据；这些来源格式（尤其是 transcript）属于内部/非稳定格式，升级后可能需要重新验证。

## 数据来源

所有适配器都输出同一套 session 模型：`sessionId / turns / spans / subagents / errors / tokens / cost / contextShape / contentIndex`，侧栏用来源标记区分 `claude` / `dsh` / `antigravity` / `bocomcode`。

| 来源 | 默认读取路径 | 格式 | 子代理 | 主要差异 / 限制 |
|---|---|---|---|---|
| **Claude Code** | `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`；子代理在 `<sessionId>/subagents/agent-<agentId>.jsonl` + `agent-<agentId>.meta.json` | JSONL transcript | 子代理 transcript 合并为子代理节点及其嵌套 LLM/工具 span | 字段来自 transcript、`api-request-shape`、`api-request.tail/blob`、`cost-state` 等；部分 `tail`/blob 未落盘时输入详情会标记缺失 |
| **DeepSeek Harness (dsh)** | `~/.dsh/sessions/<encoded-cwd>/<sessionId>/session.v4.jsonl.zstd` | zstd 压缩的 JSONL | `session.parentSession` 指向父会话且 `origin: "subagent"` 的子会话合并；`isSeeded` 独立分支不算子代理 | 无 cost；无独立 `reasoningTokens`（thinking 文本仍展示）；无逐次请求新增消息（`inputTail` 为空） |
| **Antigravity** | `~/.gemini/antigravity`（桌面）及同级 `~/.gemini/antigravity-cli`（若存在） | `conversation_summaries.db` + `conversations/*.db`（SQLite；step payload 为 protobuf blob，源码内置 wire-format 解码） | `parent_conversation_id` 非空且带 `agent_name` 的子会话合并到父会话，不在列表单列 | `contextShape = null`（无 system prompt / tools 形状）；`reasoning` tokens 记 0；无 cost；旧版加密/非 protobuf `.pb` 备份不解析；冷启动要扫描并解码本地库 |
| **BocomCode** | `~/.bocomcode/work/data/bocom-agent.db` | SQLite：`session_v2` / `session_message` / `session_part` | `session_v2.parent_id` 指向父会话的子会话合并到父会话，不在列表单列 | 是 opencode v2 改造版的数据结构；`contextShape = null`；`inputTail` 为空；cost 取 `session_v2.cost`；reasoning tokens 取 `data.tokens.reasoning` |

说明：

- 当前没有上游 OpenCode 官方插件接入，也没有 OTel Collector 接入；BocomCode 的 SQLite 适配不能等同于完整 OpenCode 支持。
- 各来源的精确字段映射、时间口径和事件类型见 [`apps/viewer/README.md`](apps/viewer/README.md)；这份文档也记录了 dsh / Antigravity / BocomCode 的已知口径差异。
- dsh 的 zstd 解压需要 `zlib.zstdDecompressSync`；Antigravity 与 BocomCode 的 SQLite 读取通过 `node:sqlite`，均以只读方式打开。

## 三个视图

### Trace：执行时间线

- 以 Gantt 时间线展示 Turn、LLM 调用、工具调用、子代理、compaction 和错误；工具按 Bash、读文件、改文件、搜索、联网、子代理、Skill、MCP 等类别编码。
- 摘要区给出调用统计：**Tool 调用**（非 Skill）与 **Skill 调用**（单独计数）分开展示，并明确 `合计 = Tool + Skill`；紧凑的「调用分布」条按真实 `toolName` 列出各工具次数，缺失工具名记为 `unknown`，与时间线记录及筛选口径一致。
- 筛选 chips：全部 / LLM / 工具（非 Skill）/ Skill / Bash / 子代理 / 压缩 / 错误；筛选「子代理」时同时匹配子代理节点及其后代 span。
- 交互：点击行打开详情；双击 Turn 行聚焦该轮；支持缩放、适应、快捷切回；「压缩空闲」可折叠活跃区间之间的长空闲段并标注空闲时长。
- 详情抽屉：耗时与 token KPI、Token 构成（input / cache read / cache write / output / thinking）、请求信息（model、querySource、stop_reason、effort、max_tokens、betas、thinking 时长、requestId）、本次调用新增消息的输入预览、thinking / 输出文本、本次发出的工具调用，以及工具入参、输出、stderr 和权限决策。
- 「输入」部分来自 Claude Code 的 `api-request.tail` → `api-request-blob`，表示**本次请求新增的消息**，不是完整 prompt；每条预览截断到 800 字符、最多显示 8 条，缺失 blob 时会标出数量。dsh / Antigravity / BocomCode 当前没有这份数据。

### Context：上下文窗口

- 只展示**主会话**的 LLM 调用（排除子代理嵌套的 LLM span）。跨调用堆叠柱按 `cache read / cache write / input` 展示 prompt 增长，数值来自来源记录的 usage。
- 展示压缩事件、峰值标注与模型上限参考线；上限根据 betas（例如 `context-1m`）和实际 prompt 做启发式推断（默认 200k、检测到 `context-1m` 时 1M、超出时再放大），不是按模型配置精确查询。
- 单次调用构成：有 `contextShape` 时，按「系统提示 / 工具定义 / 对话消息」估算比例，并把对话消息继续按 `tool_result`（按工具类别）/ `thinking` / `text` / `tool_use` / `user` / `attachment` 展开。Claude Code 与 dsh 在来源提供相应数据时可显示；Antigravity / BocomCode 的 `contextShape` 为 `null`，图表仍按 usage 绘制，构成区显示占位说明。
- 右侧固定开销：系统提示与工具定义字符量、工具列表、单次估算 × 主会话调用次数；以及当前选中调用的元数据。
- 口径：**token 是来源记录的 usage 值；内容构成按字符数 ÷ 4 估算，UI 以 `≈` 标注**。对话消息的构成是该次调用之前**累计内容**的估算，不是 transcript 中逐次上下文快照。

### Content：内容地图

- 以 squarified treemap 或条形模式展示内容体量：用户输入、思考、助手文本、工具入参、工具输出（按工具类别细分）、附件；子代理内容单独归为「子代理内容」一类，再按内容类别细分。
- 固定开销（系统提示 + 工具定义）放在独立区域，避免与会话内容混算。
- 点击色块或明细行可选中对应 span；内容体量按 `字符数 ÷ 4` 估算，调用次数和明细都来自 `contentIndex`。
- 当前 Claude Code 子代理内部的 attachment 条目未计入 Content Map。

### 通用交互与 API

- 快捷键：`1` Trace、`2` Context、`3` Content、`Esc` 关闭详情、`←/→` 在 Context 的调用间切换。
- 深链：`#/s/<sessionId>?view=trace|context|content&span=<spanId>`；顶栏可复制当前深链、打开 Trace Bundle JSON。
- 主题：**默认浅色主题**；appbar 右侧提供可见的浅色 / 暗色切换按钮（显示目标主题），原暗色主题完整保留。选择写入 `localStorage` 的 `agentlens.theme`（`light` / `dark`），刷新后恢复；`<head>` 内联脚本在样式加载前应用主题以避免闪烁，非法值或存储不可用时回退浅色。浅色 token 覆盖三视图、侧栏、抽屉、浮层、treemap、SVG 图表、类别 / token 色、hover / selected / 边框与滚动条，并保证正文与弱化文字在面板及浅色 treemap 色块上满足 WCAG 对比度（≥4.5:1）。详见 [`docs/viewer-design-spec.md`](docs/viewer-design-spec.md)。
- 侧栏：时间范围预设（全部 / 今天 / 近 7 天 / 近 30 天，按浏览器本地时区自然日边界，选择记入 `localStorage`）、搜索标题 / 项目 / 路径 / 模型、按来源筛选（计数随当前时间范围更新）、按项目文件夹分组，支持最新/最早排序；筛选后列表与可见计数同步更新，无结果时显示明确空态。时间筛选与列表显示/排序统一使用会话 `startedAt` 的本地时间。
- 选中 span 会在 Trace、Context、Content 之间联动，详情抽屉共享当前选中项。

本地 HTTP 接口（只有 GET，无鉴权、无写接口）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 存活检查；返回 `{ ok: true, projects }`（`projects` 是 Claude Code 数据目录） |
| GET | `/api/sessions` | 所有来源的会话摘要列表，含 `source`、token、耗时、错误数等 |
| GET | `/api/session/:id` | 归一化会话：`turns / spans / subagents / errors / tokens / cost / contextShape / contentIndex` |
| GET | `/api/session/:id/bundle` | 生成符合 `schemas/trace.schema.json` 的 Trace Bundle JSON |

> **Bundle 限制**：当前 `toBundle` 的映射以 Claude Code transcript 为准，源码中 `agent` 标识固定写为 `claude_code`，子代理也不作为独立 span 类型导出；dsh / Antigravity / BocomCode 的 Bundle 语义尚未单独适配和验证。Trace / Turn 上的 `tool_calls_count` 为非 Skill 工具调用，`skill_calls_count` 单独计数，`all_calls_count = tool_calls_count + skill_calls_count`。

`/api/session/:id` 的会话模型额外包含 `callStats{toolCalls,skillCalls,allCalls,byTool[{name,count}]}`；`stats` 与 `turns[]` 同步暴露 `skillCalls / allCalls / skillCount`。详细口径与来源差异见 [`apps/viewer/README.md`](apps/viewer/README.md)。

## 子代理展示

- **Trace**：子代理以 `subagent` 节点展示（⛓），内部 LLM 调用和工具调用作为嵌套 span 缩进显示；筛选「子代理」时包含其后代。详情展示 `agentId`、类型、名称、描述、model、`spawnDepth`、transcript 路径、LLM/工具数量和 token 构成。
- **Content**：子代理内容统一归入「子代理内容」类别，并按 `thinking / text / tool_use / tool_result / user` 等子类别细分；明细行显示子代理名称（⛓）。
- **Context**：子代理 LLM 调用不进入主会话上下文增长图；它们仍在 Trace 中单独可见。
- **父级关联**：
  - Claude Code：扫描 `<sessionId>/subagents/agent-*.jsonl`，优先把 `agentId` 出现在入参中的工具调用作为父 span，找不到时按子代理开始时间归属到当前 Turn（启发式）；关联本身仍是已知需要更多会话验证的点。
  - dsh：用子会话的 `session.parentSession` + `origin: "subagent"` 关联；名称来自父会话 `team/member` 或子会话 `subagent/descriptor` / 标题。
  - Antigravity：用 `parent_conversation_id` 和 `agent_name` 关联。
  - BocomCode：用 `session_v2.parent_id` 关联。
- 当前按直接父子关系合并子代理/子会话；更深层嵌套和跨来源的展示一致性未作为已验证能力。

## 隐私原则与安全边界

- **本地优先、只读**：Viewer 直接从本机文件 / SQLite 读取会话记录；transcript 只读，Antigravity 与 BocomCode 的 SQLite 以 `readOnly: true` 打开；没有写入、上传、遥测或外部资源请求，也没有数据库持久化。解析结果只保存在进程内存及按 `mtime`/大小失效的缓存中。
- **默认仅本机可访问**：默认绑定 `127.0.0.1:8787`。把 `HOST` 或 `--host` 改成非回环地址，会把包含 prompt、工具入参/输出、thinking 等内容的页面和 API 暴露给能访问该地址的人。
- **没有鉴权或脱敏**：Viewer 页面和 API 没有登录、访问控制或敏感信息过滤；本地会话可能包含代码片段、路径、命令输出甚至密钥。截图、录屏和导出前请自行检查。
- **Trace Bundle 的输出**：Bundle 对 prompt / tool args / output / error message 等字段输出 digest（以及 ref / 摘要元数据），不包含这些字段的明文；但它仍包含 token、模型、时间、span 结构等元数据，而且 `/api/session/:id/bundle` 与其他接口一样没有鉴权。
- **不要把私密会话数据提交到仓库**：`.gitignore` 已排除常见 transcript/trace/data 文件；请继续保持本地数据、导出文件和凭据不入库。

## 已知限制

- 这是**单会话本地 Viewer**，不是完整可观测平台：没有跨会话聚合、A/B 对比、评测、搜索索引、用户管理或持久化存储。
- 数据源解析面向内部/非稳定格式；解析器对未知字段和坏 JSON 行尽量跳过，但上游格式升级后仍需回归验证。
- Context / Content 的内容体量是 `字符数 ÷ 4` 的估算，不是 tokenizer 精确计数，也不是逐次上下文快照；Antigravity / BocomCode 没有请求形状数据，无法展示固定开销构成。
- Context 的模型上限是启发式推断；成本字段依赖来源提供（dsh / Antigravity 无 cost，Claude Code 来自 `cost-state`，BocomCode 来自 `session_v2.cost`）。
- Claude Code 的输入新增消息依赖 `api-request-blob` 落盘，部分 blob 缺失时只能显示缺失计数；子代理关联和未计入的 attachment 见上文。
- Trace Bundle 只完成了 Claude Code 语义下的导出；非 Claude 来源、子代理的 Bundle 语义未标准化。
- 会话列表每次请求实时解析；Antigravity 冷启动要扫描并解码本地 SQLite 库，会话量大时可能变慢，尚无落盘索引。
- 仓库提供本地 CI workflow（`.github/workflows/ci.yml`），运行 `npm run typecheck`、`npm test`、schema JSON 校验、浏览器端构建与 server 冒烟检查；`examples/` 被 gitignore，不存在时跳过示例 payload 的 `npm run validate`。

## Roadmap / TODO（均未实现）

以下条目来自 [`docs/AgentLens-开发方案.md`](docs/AgentLens-开发方案.md) 或项目规划，**当前没有实现，不应作为现有功能使用**：

- **AI 诊断**：基于 trace 的 AI 根因分析、问题解释、修复建议或自动修复；当前没有任何模型调用、诊断接口或相关 UI。
- **Go 后端**：Go 实现的 API/CLI 或单二进制分发；当前后端只有 Node.js 的 `apps/viewer/server.ts`。
- **OTel / ClickHouse 数据链路**：OTel Collector、ClickHouse 存储、normalizer、`agentlens` CLI 与 OpenCode 插件。
- **Eval**：dataset 执行器、rule / LLM judge / trajectory grader、评测报告与 A/B 实验；当前只有 `schemas/dataset.schema.json` 的数据格式定义和方案。
- **CI 与回归门禁**：`agentlens gate`、baseline 管理、评测回归门禁尚未实现；现有 GitHub Actions 只运行 typecheck、测试、schema 语法校验与 viewer 冒烟检查。
- **测试与回归保障**：现有解析器 fixture 测试、时间范围边界测试与主题偏好测试（`npm test`）已覆盖 Claude Code / dsh / Antigravity / BocomCode、调用统计、今天/近 7 天/近 30 天/跨月跨年/本地时区/未知时间，以及默认浅色、主题切换、`localStorage` 持久化/回退与暗色 token 保留；CI 已接入 typecheck/test/build/冒烟，端到端测试仍待补齐。
- **性能与扩展**：会话索引/落盘缓存、Antigravity 冷启动优化、更多 agent 适配器（如在官方 OpenCode 之上的插件）、跨来源对比和正式产品页面。
- **Bundle 统一**：为非 Claude 来源与子代理完善符合 `schemas/trace.schema.json` 的导出语义。

## Schema 与文档

| 文件 | 内容 |
|---|---|
| [`schemas/common.schema.json`](schemas/common.schema.json) | 公共定义：digest、ref、timestamp、tokens、cost、agent、状态/错误/工具分类枚举 |
| [`schemas/trace.schema.json`](schemas/trace.schema.json) | Trace Bundle：`session` + `trace` + `turns[]` + `spans[]`（`llm_call` / `tool_call` / `retrieval`）+ `errors[]` |
| [`schemas/dataset.schema.json`](schemas/dataset.schema.json) | 评测数据集 items 格式；仅 Schema，未附带执行器 |
| [`schemas/README.md`](schemas/README.md) | Schema 约定与校验说明 |
| [`apps/viewer/README.md`](apps/viewer/README.md) | 各数据源的字段映射、口径差异与 Viewer 限制 |
| [`docs/viewer-design-spec.md`](docs/viewer-design-spec.md) | Viewer 的视觉与交互设计规格 |
| [`docs/AgentLens-开发方案.md`](docs/AgentLens-开发方案.md) | 项目整体方案评审稿（包含尚未实现的采集、存储、Eval、A/B、CI 设计与 M0–M4 里程碑） |

`package.json` 提供 `typecheck` / `build` / `test` / `start` 脚本；`validate` 脚本用于校验 Trace Bundle 与 dataset 示例（按 `schemas/README.md` 使用 ajv CLI）。注意 `examples/` 目录当前被 `.gitignore` 排除，不在 Git 跟踪中；脚本运行前需要本地已有对应示例文件。

## 目录结构

```text
AgentLens/
├── apps/viewer/
│   ├── server.ts                  # Node 内置模块 HTTP server：静态页 + JSON API（Node 原生 TS 运行）
│   ├── lib/
│   │   ├── transcript.ts          # Claude Code transcript 解析、归一化与 Bundle
│   │   ├── dsh.ts                 # DeepSeek Harness 会话解析
│   │   ├── antigravity.ts         # Antigravity SQLite + protobuf 解析
│   │   └── bocomcode.ts           # BocomCode SQLite 解析
│   ├── public/
│   │   ├── types.ts               # Node/浏览器共享类型契约（仅类型）
│   │   ├── call-stats.ts          # 调用统计口径（浏览器 + Node 共用）
│   │   ├── time-filter.ts         # 侧栏时间范围筛选与本地自然日边界
│   │   ├── theme.ts               # 主题默认值、切换与 localStorage 持久化
│   │   ├── app.ts                 # 单页前端源码（零框架）
│   │   ├── {index.html,styles.css}
│   │   └── dist/                  # tsc 编译产物（gitignored，npm run build / start 生成）
│   └── test/*.test.ts             # node:test 解析/统计测试（合成 fixture）
├── .github/workflows/ci.yml       # typecheck / test / schema / build / server 冒烟
├── schemas/                       # JSON Schema Draft 2020-12
├── docs/                          # 方案与 Viewer 设计规格
├── tsconfig.{base,node,browser}.json
├── package.json                   # build / typecheck / start / dev / test / validate；无运行时依赖
└── LICENSE
```

## License

MIT，见根目录 [`LICENSE`](LICENSE)。
