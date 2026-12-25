# AgentLens 开发方案

> 版本：v0.1（2026-12-25）
> 角色：Agent 可观测性与评测架构师
> 状态：方案评审稿，未写代码
> 说明：本文所有关于 Claude Code / OpenCode 的接口描述，均来自 2026-12-25 当天的官方文档与公开仓库；标 **【需验证】** 的部分是文档未覆盖或版本相关、必须在 M0 spike 中实测确认的。

---

## 0. 调研结论摘要（先看这一页）

### 0.1 Claude Code（官方 OTel，能力最完整）

来源：Claude Code 官方文档 [Monitoring](https://code.claude.com/docs/en/monitoring-usage)（页面 `dateModified` 2026-12-22，文档中出现的最新版本号为 v2.1.349）。

| 项 | 结论 |
|---|---|
| 开关 | `CLAUDE_CODE_ENABLE_TELEMETRY=1`（必开）；traces 额外需要 `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1` |
| Signals | **Metrics**（`OTEL_METRICS_EXPORTER`：console/otlp/prometheus/none）、**Logs/Events**（`OTEL_LOGS_EXPORTER`：console/otlp/none）、**Traces（beta）**（`OTEL_TRACES_EXPORTER`：console/otlp/none） |
| 协议/端口 | OTLP，`OTEL_EXPORTER_OTLP_PROTOCOL` 支持 `grpc` / `http/json` / `http/protobuf`；默认按 endpoint scheme 推断（v2.1.323+）；常见 4317 / 4318 |
| 导出间隔 | metrics 默认 60s、logs 默认 5s、traces 默认 5s（`OTEL_TRACES_EXPORT_INTERVAL`） |
| Span 结构 | `claude_code.interaction`（一次用户 prompt = 一个 turn 的 root）→ 子 span：`claude_code.llm_request`、`claude_code.hook`（detailed beta 才有）、`claude_code.tool` → `claude_code.tool.blocked_on_user` + `claude_code.tool.execution`（subagent 的 span 挂在 tool.execution 下） |
| Span 关键属性 | llm_request：`model`、`gen_ai.system`（恒为 anthropic）、`query_source_safe`、`agent_id`/`parent_agent_id`、`speed`、`effort`、`duration_ms`、`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_creation_tokens`、`stop_reason`。**注意：不设置 `gen_ai.usage.*`**，需自行换算 |
| Tool span 属性 | `tool_name`、`tool_name_safe`、`tool_use_id`（= `gen_ai.tool.call.id`）、`duration_ms`、`bash_command_class`、`bash_argv0`、`success`、`error_class`；`file_path` / `full_command` / `skill_name` / `subagent_type` 需 `OTEL_LOG_TOOL_DETAILS=1` |
| 内容（prompt/工具入参/工具输出） | **默认脱敏**（`<REDACTED>`）。开关：`OTEL_LOG_USER_PROMPTS=1`、`OTEL_LOG_TOOL_DETAILS=1`、`OTEL_LOG_TOOL_CONTENT=1`、`OTEL_LOG_RAW_API_BODIES=1`（可 60KB 截断，`CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH` 可调） |
| 更细的内容属性 | `new_context` / `system_prompt_preview` / `response.model_output` / `tool_input` 等只在 **detailed beta tracing** 下才有：`ENABLE_BETA_TRACING_DETAILED=1` + `BETA_TRACING_ENDPOINT`（交互式 CLI 还需组织白名单）。**不在稳定 schema 内，不建议生产依赖** |
| 关联键 | Events 带 `prompt.id`（一个 user prompt 的 UUID）、`event.sequence`、`message.uuid`、`request_id`、`tool_use_id`；span 活跃期间事件还带 `trace_id`/`span_id` |
| 事件（logs） | `claude_code.user_prompt`、`assistant_response`、`tool_result`、`api_request`、`api_error`、`api_refusal`、`tool_decision`、`safety`、`compaction`、`subagent_completed`、`api_retries_exhausted`、`internal_error`、`mcp_server_connection`、`skill_activated` 等 20+ 种 |
| W3C 上下文传播 | 默认给 Anthropic API 请求、MCP(http/sse)、本地命令（Bash/hook 的 `TRACEPARENT` 环境变量）注入 `traceparent`；**`-p` / Agent SDK 会话会读取入站 `TRACEPARENT`**，让 interaction span 成为调用方 span 的子节点。**这条对 Eval Runner 关联 trace 极其关键** |
| Metrics | `claude_code.session.count`、`token.usage`、`cost.usage`、`lines_of_code.count`、`commit.count`、`pull_request.count`、`code_edit_tool.decision`、`active_time.total` |
| 资源属性 | `session.id`、`app.version`、`organization.id`、`user.account_uuid`、`user.email`、`terminal.type`、`vcs.*`（`OTEL_METRICS_INCLUDE_REPOSITORY`）、`host.name`/`host.id`（`OTEL_RESOURCE_INCLUDE_HOST=1`，v2.1.326+） |

**调研结论**：Claude Code 侧可以只靠官方 OTel 拿到「turn → LLM 调用 → 工具调用 → 权限等待 → subagent」的完整骨架，且无需侵入。短板是：traces 仍为 beta、内容默认脱敏、详细内容属性不稳定、一个 session 的多个 turn 是**多个独立 OTel trace**（不是一条），需要我们在上层聚合。

### 0.2 OpenCode（无官方 OTel，走插件 + 社区插件）

来源：OpenCode 文档 [Plugins](https://opencode.ai/docs/plugins/)、[Building plugins](https://opencode.ai/docs/build/plugins/)，社区插件 [DEVtheOPS/opencode-plugin-otel](https://github.com/DEVtheOPS/opencode-plugin-otel)（159★，2.x 对应 OpenCode V2）。

| 项 | 结论 |
|---|---|
| 官方 OTel | **截至调研，OpenCode 官方文档未见内置 OTel/遥测配置项**；官方能力是**插件系统**（【需验证】V2 是否有内置 telemetry 开关） |
| 插件机制（V2） | `import { Plugin } from "@opencode/plugin"`，`export default Plugin.define({ id, async setup(ctx) {...} })`；配置在 `opencode.json(c)` 的 `plugins` 数组（V1 是 `plugin` 键 + 命名导出 `OtelPlugin`）；本地插件放 `.opencode/plugins/` 自动加载；一个包可分 server / tui / gui / rpc 四个 part |
| V2 事件流 | 相比 V1 更细：`session.execution.*`、`session.step.*`、`session.tool.*`、`session.usage.updated`、`session.retry.scheduled`、`permission.asked` / `permission.replied`、`session.created`（带 `parentID` 表示子会话）；V1 的 `message.updated` / `message.part.updated` / `command.executed` / `session.diff` 已移除 |
| 社区插件已做到的 | 指标：`opencode.session.count`、`token.usage`（input/output/**reasoning**/cacheRead/cacheCreation）、`cost.usage`、`tool.duration`、`retry.count`、`subtask.count` 等；trace 分 `session` / `llm` / `tool` 三类，span 带 `llm.input_messages` / `input.value` / `output.value` / `llm.output_messages`；支持 `OPENCODE_OTLP_ENDPOINT`、`OPENCODE_OTLP_PROTOCOL`、`OPENCODE_SPAN_ATTRIBUTES`、`OPENCODE_TRACEPARENT`、`OPENCODE_DISABLE_TRACES`、`OPENCODE_CAPTURE_PROMPT_IN_LOGS` |
| 其他社区插件 | `NeverMore93/opencode-otel`、`felixti/opencode-otel-plugin`（均小体量，可作为实现参考） |

**调研结论**：OpenCode 必须靠插件；建议 AgentLens **自己维护一个薄插件**（`@agentlens/opencode-plugin`），只做「事件 → 结构化事件 → OTLP/HTTP 直送 Collector」，避免依赖社区插件的属性命名（其 `opencode.*` 命名与 Claude Code 不一致，且 V2 事件模型仍在演进）。

### 0.3 两端差异（决定 Schema 设计）

| 维度 | Claude Code | OpenCode |
|---|---|---|
| 传输 | 官方 OTel SDK 直出 OTLP | 插件内用 OTel JS SDK 出 OTLP |
| 命名空间 | `claude_code.*` | `opencode.*`（社区插件） |
| 时间粒度 | interaction / llm_request / tool / tool.execution / hook | session / step(llm) / tool / execution / permission / retry |
| Turn 边界 | `claude_code.interaction` span | `session.execution.*` 或 step 序列聚合【需验证】 |
| Token | input / output / cache_read / cache_creation | input / output / reasoning / cacheRead / cacheCreation |
| 成本 | `api_request` 事件的 `cost_usd`；metric `claude_code.cost.usage` | `opencode.cost.usage`（按 provider 定价表估算） |
| 权限等待 | `tool.blocked_on_user` span（decision/source/duration） | `permission.asked` / `permission.replied` 事件 |
| 重试 | `api_retries_exhausted` 事件、llm_request 的 `gen_ai.request.attempt` span event | `session.retry.scheduled` 事件 |
| 内容捕获 | 多级 gate，默认脱敏 | 插件开关（`OPENCODE_CAPTURE_PROMPT_IN_LOGS` 等） |
| 关联键 | `prompt.id`、`tool_use_id`、`session.id` | `sessionID`、`messageID`、`callID`【需验证】 |

**结论**：两边字段名、粒度、默认脱敏策略都不同，**不能指望 OTel 语义约定直接统一**。AgentLens 必须有一层自己的归一化（normalizer）+ 原始事件留存，否则 Eval 需要的字段（工具入参、diff、测试输出、权限决策）会在 OTel 层丢失。

### 0.4 竞品结论（详见第 6 节前的对比表）

| 产品 | 定位 | 对 AgentLens 的意义 |
|---|---|---|
| Langfuse | 开源 LLM 观测 + prompt 管理 + datasets/experiments + LLM-judge；已有官方 [Claude Code 集成页](https://langfuse.com/integrations/developer-tools/claude-code) | 最接近的「可借鉴对象」；但它把 coding agent 当普通 OTel 数据源，**不做双端同任务对比，不做 CI 回归门禁** |
| Phoenix (Arize) | OTLP 原生、单容器、自带 evals + experiments + 数据集 | 本地开发体验的标杆；缺门禁与多 agent 对比 |
| Opik (Comet) | 开源，eval 框架最全（含 trajectory 指标） | grader 设计可借鉴；自托管组件偏多 |
| Braintrust | 评测/实验体验与 CI 集成最好，闭源 SaaS | 门禁/实验报告形态可借鉴；不可本地优先 |
| LangSmith | LangChain 生态绑定，闭源（企业版可自托管） | 与 coding agent 场景关联弱 |
| Helicone | LLM 网关视角（成本/缓存/限流） | 不做轨迹级评测 |
| AgentOps | agent session replay、多 agent 视图，Python SDK 侵入式 | 轨迹回放 UI 可借鉴 |

**AgentLens 的差异化**：**本地优先 + Coding Agent 原生（Claude Code / OpenCode 同任务双端对比）+ 轨迹级 Eval + 回归门禁（CI 一等公民）**。别人把 coding agent 当「又一个 OTel 数据源」，我们把「对比与门禁」做成产品主线。

---

## 1. 项目定位与边界

### 1.1 一句话定位

**AgentLens 是面向 Coding Agent 的本地优先可观测与质量闭环平台：把 Claude Code / OpenCode 的执行过程统一成可查询、可回放、可评测的 Trace，并用 A/B 对比与回归门禁把「Agent 质量」变成可量化的 CI 指标。**

### 1.2 目标用户

| 用户 | 痛点 | AgentLens 给什么 |
|---|---|---|
| 内部平台 / 基础设施团队 | 团队里 Claude Code、OpenCode 都在用，出了问题（跑偏、烧 token、工具报错）无法复盘 | 统一 Trace + 回放 + 成本/耗时看板 |
| 用 coding agent 做批量自动化的团队（修 bug、迁移、代码审查） | 换了模型/版本/prompt，不知道是变好还是变坏 | A/B 实验 + 回归门禁 |
| 评测 / 研究团队 | 现有评测工具面向 RAG/chatbot，不懂「工具序列、文件 diff、测试结果」 | 轨迹级 grader + 可复现任务集 |
| 内部平台工程师（CI/CD 负责人） | 想让 agent 质量像单测一样卡在合并前 | `agentlens gate` + GitHub Action |

### 1.3 MVP 范围（M0–M2 必须做到）

1. 一条命令本地起全套（docker compose：Collector + ClickHouse + AgentLens API）。
2. 一条命令接入 Claude Code（写 env/settings）和 OpenCode（写插件配置）。
3. 一次执行 → 落库 → `agentlens traces show <id>` 能看到 turn / LLM call / tool call / token / cost / 错误。
4. **最小闭环：同一个任务在 Claude Code 与 OpenCode 各跑一遍，产出并排对比表（成功率、耗时、token、成本、工具调用次数）。**
5. 一个 dataset 格式 + rule grader + LLM judge，`agentlens eval run` 产出报告。
6. `agentlens ab run` 产出带置信区间的对比报告。
7. `agentlens gate` 可被 CI 调用并返回非 0 退出码。

### 1.4 明确不做（MVP 阶段）

- ❌ 不做 LLM Gateway / Proxy：不拦截、不改写模型请求（Helicone/LiteLLM 的赛道）。
- ❌ 不做通用 LLM 可观测（chatbot/RAG）：数据结构可以兼容，但不为它做功能。
- ❌ 不做 prompt 管理平台、不做模型微调、不做线上多租户 SaaS 计费。
- ❌ 不做完整 Web 控制台：MVP 用 CLI + 最小只读页面（trace 列表/详情/对比）。
- ❌ 不承诺 OpenCode 官方插件形态：先用自维护插件，接口随 V2 演进。
- ❌ 不做「自动修复 agent」：只观测、评测、门禁。

---

## 2. 总体架构

### 2.1 组件图（文字描述）

```
┌─────────────────────────────────────────────────────────────────────┐
│  被观测对象（本地或 CI 容器内）                                       │
│  ┌────────────────────┐   OTLP/HTTP|gRPC   ┌──────────────────────┐ │
│  │ Claude Code        │ ──────────────────▶ │                      │ │
│  │ (官方 OTel, beta)  │                     │  OTel Collector      │ │
│  └────────────────────┘                     │  (agentlens-         │ │
│  ┌────────────────────┐   OTLP/HTTP         │   collector)         │ │
│  │ OpenCode +         │ ──────────────────▶ │                      │ │
│  │ @agentlens/plugin  │                     │  receivers: otlp     │ │
│  └────────────────────┘                     │  processors:         │ │
│  ┌────────────────────┐   OTLP/HTTP         │   memory_limiter,    │ │
│  │ Eval Runner 自己的 │ ──────────────────▶ │   attributes(脱敏),  │ │
│  │ run/task span      │                     │   redaction, filter, │ │
│  └────────────────────┘                     │   tail_sampling,     │ │
│                                             │   batch              │ │
│                                             │  exporters:          │ │
│                                             │   clickhouse(主),    │ │
│                                             │   file(raw 备份)     │ │
│                                             └──────────┬───────────┘ │
└────────────────────────────────────────────────────────┼─────────────┘
                                                         ▼
┌─────────────────────────────────────────────────────────────────────┐
│  Storage（ClickHouse）                                               │
│  otel_traces / otel_logs / otel_metrics  ← Collector 直写（原始）      │
│  agentlens_spans / agentlens_traces / agentlens_raw_events ← 归一化  │
│  agentlens_datasets / eval_runs / eval_results / experiments /        │
│  baselines                                                            │
└───────────────┬─────────────────────────────────────────────────────┘
                ▼
┌──────────────────────────────┐   ┌──────────────────────────────────┐
│  agentlens-normalizer        │   │  agentlens-api (Query)           │
│  读 otel_* → 写 agentlens_*  │   │  /v1/traces /v1/datasets         │
│  (adapter: claudecode/       │   │  /v1/eval /v1/experiments        │
│   opencode)                  │   │  /v1/gate                        │
└──────────────┬───────────────┘   └──────────┬───────────────────────┘
               │                              │
               ▼                              ▼
┌──────────────────────────────┐   ┌──────────────────────────────────┐
│  agentlens CLI               │   │  agentlens UI（最小只读页）        │
│  collect / traces / dataset  │   │  trace 列表 / 详情 / A/B 报告      │
│  eval / ab / gate            │   └──────────────────────────────────┘
└──────────────┬───────────────┘
               ▼
┌─────────────────────────────────────────────────────────────────────┐
│  Eval Runner（容器化任务执行）                                         │
│  per-case 容器：repo@commit + agent + 任务 → 产出 artifacts + trace_id │
│  graders: rule / llm_judge / trajectory_judge                         │
└──────────────┬─────────────────────────────────────────────────────┘
               ▼
┌─────────────────────────────────────────────────────────────────────┐
│  CI Gate（GitHub Action / GitLab CI）                                 │
│  agentlens gate check → 读 baseline → 比较 → exit code / PR comment    │
└─────────────────────────────────────────────────────────────────────┘
```

### 2.2 数据流：一次 Agent 执行如何变成可查询、可回放的 Trace

1. **注入上下文**：Eval Runner（或用户 shell）在执行前设置 `TRACEPARENT`（W3C traceparent，Claude Code `-p` 会读取；OpenCode 插件读 `OPENCODE_TRACEPARENT`）+ AgentLens 自定义属性（`agentlens.task_id`、`agentlens.experiment_id`、`agentlens.variant`、`agentlens.dataset_item_id`）。
2. **Agent 执行**：Claude Code 官方 OTel 产出 spans/logs/metrics；OpenCode 插件把 V2 事件转成 spans/logs。两者都指向 Collector 的 OTLP 端口。
3. **Collector 处理**：`memory_limiter` → `attributes/redaction`（按规则删/哈希敏感字段）→ `filter`（丢弃噪声）→ `tail_sampling`（错误与慢 trace 全留，正常 trace 按比例留）→ `batch` → `clickhouse` exporter（写 `otel_traces` / `otel_logs`）。
4. **归一化**：`agentlens-normalizer` 读取新写入的 `otel_*` 行，按 `agentlens.schema_version` 与 `agent` 属性走对应 adapter，产出：
   - `agentlens_traces`（一个任务/会话一行）
   - `agentlens_spans`（turn / llm_call / tool_call / retrieval / error 统一行）
   - `agentlens_raw_events`（原始事件 JSON，可回放）
5. **查询与回放**：`agentlens traces list/show/replay` 走 API → 读归一化表 + 原始事件表，按时间线还原「用户 prompt → 思考/LLM 调用 → 工具调用 → 结果 → 下一步」。
6. **进入 Eval**：`agentlens dataset add --from-trace <trace_id>` 把一次成功/失败执行固化为评测用例；`agentlens eval run` 在容器里重放任务，产出新的 trace + artifacts，grader 打分写 `eval_results`。
7. **对比与门禁**：`agentlens ab run` 比较两组 variant 的 `eval_results`；`agentlens gate check` 读 `baselines` 与阈值，输出 pass/fail 与 PR 评论。

**关键设计判断：OTel trace ≠ AgentLens trace。**
Claude Code 的每个 turn 是一个独立 OTel trace（root = `claude_code.interaction`），一个 session 的多个 turn 是多个 trace id；OpenCode 插件按 session 起 span。AgentLens 定义自己的 **Trace = 一次任务/会话运行**（eval 的最小单元），内部由 1..N 个 OTel trace（`trace_group_id` / `session_id` 关联）组成。**不要直接把 OTel trace 当业务对象。**

---

## 3. 统一 Trace Schema

### 3.1 设计原则

1. **可空、可扩展**：所有字段允许缺失，用 `null` 而不是空字符串；新增字段只加不删；`schema_version` 单调递增。
2. **原始与归一化分离**：归一化行带 `raw_ref` 指向 `agentlens_raw_events`，任何字段丢了都能回捞。
3. **身份字段不可丢**：`agent`、`agent_version`、`model`、`session_id`、`native_span_id` 必须保留，便于按版本对比。
4. **内容与元数据分离**：`*_digest`（哈希）常驻，明文只在 `content_ref` 存在时按权限读取。
5. **成本可重算**：记录 `cost_source`（`agent_reported` | `recomputed` | `unknown`）与 `pricing_table_version`。

### 3.2 核心实体与字段

> 机器可读版：`schemas/common.schema.json`、`schemas/trace.schema.json`、`schemas/dataset.schema.json`（示例与校验命令见 `schemas/README.md`）。

#### Trace（一次任务/会话运行，Eval 的最小单元）

| 字段 | 类型 | 说明 |
|---|---|---|
| `trace_id` | string(32 hex) | AgentLens trace id（W3C 格式，由 runner 生成或取首个 root span 的 trace id） |
| `trace_group_id` | string | 同一任务的多 turn OTel trace 分组键（= session_id 或 runner 生成的 run id） |
| `schema_version` | string | 如 `2026-12-01` |
| `agent` | enum | `claude_code` \| `opencode` \| `other` |
| `agent_version` | string | `app.version` / opencode version |
| `model` | string | 主模型 id（多次调用取加权众数） |
| `session_id` | string | 原生 session id（Claude `session.id` / OpenCode sessionID） |
| `task_id` / `dataset_item_id` | string? | 来自 `agentlens.task_id` 等注入属性 |
| `experiment_id` / `variant` | string? | A/B 用 |
| `repo_url` / `git_sha` | string? | 来自 `vcs.*` 或 runner 注入 |
| `env_fingerprint` | string | runner 注入：镜像 digest + 依赖锁哈希 + 配置哈希 |
| `started_at` / `ended_at` | timestamp | 取 min/max span 时间 |
| `duration_ms` | int64 | 端到端墙钟 |
| `status` | enum | `ok` \| `error` \| `timeout` \| `cancelled` |
| `turns_count` | int | turn 数 |
| `llm_calls_count` | int | LLM 调用次数 |
| `tool_calls_count` | int | 非 Skill 工具调用次数（Skill 单列） |
| `skill_calls_count` | int | Skill 工具调用次数（与 `tool_calls_count` 互斥） |
| `all_calls_count` | int | `tool_calls_count + skill_calls_count` |
| `errors_count` | int | 错误数 |
| `tokens` | object | `{input, output, cache_read, cache_write, reasoning}` |
| `cost_usd` | float | 总成本；`cost_source` 标注来源 |
| `stop_reason` | string? | 最后一步的 stop_reason |
| `root_span_ids` | string[] | 组内的 OTel trace/span ids |

#### Turn（一次用户输入 → 完成一次交互）

| 字段 | 说明 |
|---|---|
| `trace_id` / `turn_index` | 归属与序号（`interaction.sequence` 或按时间排序） |
| `prompt_id` | Claude `prompt.id`；OpenCode 用 messageID【需验证】 |
| `otel_trace_id` / `root_span_id` | 对应的 OTel trace（Claude：`claude_code.interaction` 的 span） |
| `user_prompt_digest` / `user_prompt_ref` | 明文受 gate 控制 |
| `started_at` / `duration_ms` | |
| `llm_calls_count` / `tool_calls_count` / `skill_calls_count` / `all_calls_count` | 口径同 Trace，互斥拆分 |
| `tokens` / `cost_usd` | |
| `status` / `error_ref` | |
| `compaction` | bool：是否触发上下文压缩（Claude `compaction` 事件） |

#### LLM Call

| 字段 | 说明 |
|---|---|
| `span_id` / `parent_span_id` / `turn_index` / `seq` | |
| `model` / `provider` | `gen_ai.request.model` / `gen_ai.system` |
| `query_source` | Claude `query_source_safe`（`repl_main_thread` / `agent.builtin.*`） |
| `agent_id` / `parent_agent_id` | subagent 归属 |
| `input_tokens` / `output_tokens` / `cache_read_tokens` / `cache_creation_tokens` / `reasoning_tokens` | 统一命名；Claude 的 cache_creation → `cache_write` |
| `cost_usd` / `cost_source` | |
| `duration_ms` / `ttft_ms`? | ttft 若上游不提供则 null【需验证】 |
| `retry_count` | 来自 `gen_ai.request.attempt` span event / `api_retries_exhausted` |
| `stop_reason` | `end_turn` / `tool_use` / `max_tokens` / `refusal` ... |
| `status` / `error_class` | span status ERROR 时记录 |
| `request_digest` / `request_ref` / `response_digest` / `response_ref` | 明文走 raw_events |
| `effort` / `speed` | Claude 特有，OpenCode 为 null |

#### Tool Call

| 字段 | 说明 |
|---|---|
| `span_id` / `parent_span_id` / `turn_index` / `seq` | |
| `tool_name` / `tool_name_safe` / `tool_use_id` | `tool_use_id` = `gen_ai.tool.call.id` |
| `category` | enum：`file_read` `file_edit` `shell` `search` `web` `mcp` `agent` `skill` `other`（由 tool_name 映射） |
| `args_digest` / `args_ref` | 入参明文受 gate |
| `file_path_digest` / `file_path_ref` | Claude `file_path`（gated） |
| `bash_command_class` / `bash_argv0` | Claude 自带 |
| `mcp_server_name` / `mcp_tool_name` | Claude `OTEL_LOG_TOOL_DETAILS` 或 `tool_decision` 事件 |
| `success` / `error_class` / `error_ref` | `tool.execution.success` / `error_class` |
| `duration_ms` | 执行时长（不含等待） |
| `wait_permission_ms` / `decision` / `decision_source` | `blocked_on_user` 的 duration/decision/source；OpenCode 由 `permission.*` 事件推导 |
| `output_digest` / `output_ref` / `output_bytes` | 工具输出（Claude `tool.output` span event，需 `OTEL_LOG_TOOL_CONTENT=1`） |
| `diff_ref` | Edit 工具的 structured patch（`tool.output.diff`，需 `OTEL_LOG_TOOL_DETAILS`） |

#### Retrieval（Coding Agent 语境下的「检索」= 读文件/搜索/联网）

| 字段 | 说明 |
|---|---|
| 复用 Tool Call 结构，`category ∈ {file_read, search, web}` | |
| `query_digest` / `query_ref` | Grep/Glob/WebSearch 的查询串 |
| `result_count` / `result_bytes` | 命中数/返回大小 |
| `cache_hit` | bool（Claude 的 cache_read_tokens 可推导，可选） |

#### Error

| 字段 | 说明 |
|---|---|
| `error_id` / `trace_id` / `span_id` / `turn_index` | |
| `type` | enum：`llm_error` `llm_refusal` `tool_error` `permission_denied` `retry_exhausted` `timeout` `compaction` `cancelled` `internal` |
| `error_class` | 归一化分类（如 `ENOENT`、`ShellError`、`rate_limit`） |
| `message_digest` / `message_ref` | 明文走 raw |
| `recoverable` | bool（agent 是否自行恢复） |
| `related_tool_use_id` / `related_request_id` | |

#### Token / Cost / Latency（横切）

- Token：五类（input/output/cache_read/cache_write/reasoning），所有实体上都有 `tokens` 子对象；Trace 级为汇总。
- Cost：`cost_usd` + `cost_source` + `pricing_table_version`；Claude 用 `api_request.cost_usd`，OpenCode 用 `opencode.cost.usage`，缺失时用本地定价表重算。
- Latency：每个实体都有 `duration_ms`；Trace 级额外给 `p50/p95` 由查询侧算。

### 3.3 兼容 Claude Code 与 OpenCode 的差异：Adapter 映射表

| 统一实体 | Claude Code 来源 | OpenCode 来源 |
|---|---|---|
| Trace | 按 `session.id` + 注入的 `agentlens.*` 属性聚合；每 turn 一个 OTel trace | 插件 `session` span（或 session 级聚合） |
| Session | 属性 `session.id`（`/clear` 会换 id） | `session.created` 的 sessionID；子会话看 `parentID` |
| Turn | `claude_code.interaction` span（`prompt.id`） | `session.execution.*` 区间或 step 序列聚合【需验证】 |
| LLM Call | `claude_code.llm_request` | 插件 llm span（`session.step.*`） |
| Tool Call | `claude_code.tool` + `.blocked_on_user` + `.execution` 三个 span 合成一行 | 插件 tool span / `session.tool.*` |
| Retrieval | `tool_name ∈ {Read, Grep, Glob, WebFetch, WebSearch}` | 同名工具映射表 |
| Error | span status ERROR + `error_class` + `api_error`/`internal_error`/`api_retries_exhausted` 事件 | 插件 error/retry 事件 |
| Token | `input_tokens`/`output_tokens`/`cache_read_tokens`/`cache_creation_tokens` | `input`/`output`/`reasoning`/`cacheRead`/`cacheCreation` |
| Cost | `api_request.cost_usd` / `claude_code.cost.usage` | `opencode.cost.usage` |
| 权限 | `tool.blocked_on_user`（decision/source） | `permission.asked` / `permission.replied` |
| Subagent | `agent_id` / `parent_agent_id`，嵌套在 `tool.execution` 下 | 子 session（`session.created` with `parentID`） |

**兼容策略**：
- **Adapter 按 `agent` 属性路由**，每个 adapter 只负责「读 otel_* 行 → 写统一行」，不互相污染。
- **未知字段不丢**：`agentlens_spans.extra` 存 JSON，adapter 升级不要求重跑。
- **版本化**：`adapter_version` 写入每行，便于回滚与对比。
- **原始事件兜底**：`agentlens_raw_events` 保留完整 payload，归一化失败可重放。

### 3.4 示例（归一化后的一个 Tool Call）

```json
{
  "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
  "span_id": "00f067aa0ba902b7",
  "turn_index": 1,
  "seq": 3,
  "tool_name": "Bash",
  "tool_name_safe": "Bash",
  "tool_use_id": "toolu_01ABC...",
  "category": "shell",
  "args_digest": "sha256:9f2c...",
  "args_ref": "raw_evt_000123",
  "bash_command_class": "package_manager",
  "bash_argv0": "npm",
  "success": true,
  "error_class": null,
  "duration_ms": 4210,
  "wait_permission_ms": 180,
  "decision": "accept",
  "decision_source": "config",
  "output_digest": "sha256:7ab1...",
  "output_ref": "raw_evt_000124",
  "output_bytes": 1820
}
```

---

## 4. 采集与接入方案

### 4.1 公共 OTel 配置（Collector）

```yaml
# collectors/otel-collector.yaml
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4317 }
      http: { endpoint: 0.0.0.0:4318 }

processors:
  memory_limiter: { check_interval: 1s, limit_mib: 1024 }
  attributes/redaction:
    actions:
      - { key: user.email, action: delete }
      - { key: user.account_uuid, action: delete }
      - { key: user.account_id, action: delete }
      - { key: organization.id, action: delete }
      - { key: user_prompt, action: update, value: "<REDACTED>" }
      - { key: tool_input, action: update, value: "<REDACTED>" }
  filter/noise:
    error_mode: ignore
    traces:
      span:
        - 'name == "claude_code.hook"'   # 可选：先丢 hook 噪声
  tail_sampling:
    decision_wait: 10s
    policies:
      - { name: keep-errors, type: status_code, status_code: { status_codes: [ERROR] } }
      - { name: keep-slow, type: latency, latency: { threshold_ms: 30000 } }
      - { name: keep-eval, type: string_attribute, string_attribute: { key: agentlens.experiment_id, values: [".*"] } }
      - { name: sample-rest, type: probabilistic, probabilistic: { sampling_percentage: 10 } }
  batch: { send_batch_size: 1024, timeout: 5s }

exporters:
  clickhouse:
    endpoint: tcp://clickhouse:9000
    database: otel
    traces_table_name: otel_traces
    logs_table_name: otel_logs
    create_schema: true
  file/raw_backup:
    path: /data/raw/otel.jsonl

service:
  pipelines:
    traces: { receivers: [otlp], processors: [memory_limiter, attributes/redaction, filter/noise, tail_sampling, batch], exporters: [clickhouse, file/raw_backup] }
    logs:   { receivers: [otlp], processors: [memory_limiter, attributes/redaction, batch], exporters: [clickhouse] }
    metrics:{ receivers: [otlp], processors: [memory_limiter, batch], exporters: [clickhouse] }
```

**注意**：
- `tail_sampling` 要求同一 trace 的 span 到达同一 Collector 实例；单机/小规模没问题，水平扩展时需 `loadbalancing` exporter 按 traceID 路由【需验证具体配置】。
- `clickhouse` exporter 的表结构是固定的 `otel_traces`；归一化表由 normalizer 另建。
- 脱敏要**双保险**：Agent 侧默认不开内容 gate + Collector 侧再删一遍。不要依赖单一层。

### 4.2 Claude Code 接入

方式 A：环境变量（推荐 MVP，写进 `~/.claude/settings.json` 的 `env` 或 shell profile）

```bash
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1        # 开 traces（beta）
export OTEL_TRACES_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=otlp
export OTEL_METRICS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
# 内容默认脱敏；按需开启（建议只在本地调试时开）
# export OTEL_LOG_USER_PROMPTS=1
# export OTEL_LOG_TOOL_DETAILS=1
# export OTEL_LOG_TOOL_CONTENT=1
export OTEL_RESOURCE_ATTRIBUTES="agentlens.install=local,agentlens.user=$(whoami)"
```

方式 B：`agentlens collect install --agent claude-code` 自动写入 `~/.claude/settings.json` 的 `env` 块（**不要覆盖已有字段**，只 merge；并备份原文件）。

**注意事项**：
- 部分变量在 managed settings 下会被管理员锁定/移除（文档：managed settings 会锁 OTLP 目标），安装时要检测并提示。
- `ENABLE_BETA_TRACING_DETAILED` + `BETA_TRACING_ENDPOINT` 是另一套「detailed beta tracing」，**不建议生产开**（导出量大、内容属性不稳定）。
- `-p` / Agent SDK 模式会读取入站 `TRACEPARENT` → Eval Runner 必须设置它。
- 版本要求：traces 相关属性（如 `parent.source`、`error_class`、`host.*`）有最低版本要求，安装脚本应检查 `claude --version` 并警告【需验证具体最低版本】。

### 4.3 OpenCode 接入（自维护插件）

```
plugins/opencode-agentlens/
├── package.json        # name: @agentlens/opencode-plugin, deps: @opencode/plugin, @opentelemetry/*
├── src/index.ts        # export default Plugin.define({ id: "agentlens", setup })
├── src/events.ts       # V2 事件 → 统一事件模型
├── src/otel.ts         # OTel JS SDK: TracerProvider + LoggerProvider + OTLP exporter
└── src/redact.ts       # 脱敏
```

`opencode.json(c)`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "@agentlens/opencode-plugin",
      "options": { "endpoint": "http://localhost:4318", "captureContent": false } }
  ]
}
```

插件要做的四件事：
1. 订阅 V2 事件：`session.created`、`session.execution.*`、`session.step.*`、`session.tool.*`、`session.usage.updated`、`session.retry.scheduled`、`permission.asked/replied`【需验证事件 payload 字段】。
2. 维护 session → turn → step 的上下文栈，产出 `agentlens.opencode.session` / `step` / `tool` span，属性名**直接用 AgentLens 统一命名**（`agentlens.*` + `gen_ai.*`），减少 normalizer 负担。
3. 读取 `OPENCODE_TRACEPARENT` / `agentlens.*` 环境变量做上下文注入。
4. 默认脱敏：prompt、工具入参、文件内容只发 digest + 可选原文。

**取舍**：为什么不直接用社区插件 `@devtheops/opencode-plugin-otel`？
- 优点：现成、指标全、兼容 Claude Code 命名（可设 `OPENCODE_METRIC_PREFIX=claude_code.`）。
- 缺点：属性命名是 `opencode.*`，与我们的统一 schema 不一致；V2 事件模型仍在变，第三方插件跟进节奏不可控；内容捕获开关粒度不一定满足我们的脱敏要求。
- **建议**：MVP 先用社区插件跑通（验证可行性），同时开发自维护插件；normalizer 同时支持两套命名。

### 4.4 脱敏与采样策略

| 层 | 策略 |
|---|---|
| Agent 侧 | Claude Code 默认不开 `OTEL_LOG_USER_PROMPTS/TOOL_DETAILS/TOOL_CONTENT`；OpenCode 插件 `captureContent=false` 默认 |
| Collector 侧 | `attributes` processor 删除 `user.email`/`user.account_uuid`/`user.account_id`/`organization.id`；正则替换路径中的用户名（`/Users/<name>` → `/Users/<user>`）；密钥扫描（`sk-`、`ghp_`、`AKIA`、`Bearer `）命中则整段替换为 `<SECRET_REDACTED>` |
| 存储侧 | 明文内容只进 `agentlens_raw_events`（带 TTL），归一化表只存 digest + ref |
| 采样 | 头部采样：按 `agentlens.experiment_id` 全留；尾部采样：ERROR / 慢 trace 全留，正常 trace 10%【MVP 可先 100% 保留，数据量小】 |
| 保留 | `agentlens_raw_events` 7 天（可配）；归一化 trace 90 天；eval 结果永久（小） |
| 访问 | 内容 ref 读取需要 `--include-content` 显式开关，默认不展示 |

### 4.5 本地 transcript 直读（M0 已验证，`apps/viewer`）

在 OTel Collector 接入之前，Claude Code 的本地聊天记录可以直接当数据源（`~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`，子代理在 `<sessionId>/subagents/agent-<agentId>.jsonl`）。实测（v2.1.353）能拿到：

| 统一模型字段 | 本地来源 |
|---|---|
| Turn | `user` 条目（排除 `isMeta` / `tool_result`；`<task-notification>` 记 background；`<command-name>` 记 slash command） |
| LLM Call | `assistant` 条目按 `requestRef` 分组（= `api-request.id`），`message.usage` 提供 input/output/cache_read/cache_creation/thinking tokens；`api-request.timestamp` → 最后一条 `assistant.timestamp` 即耗时 |
| Tool Call | `tool_use` block + `call-started`（开始）+ `tool_result`（结束、is_error）+ `toolUseResult.stdout/stderr` + `permissionDecision` |
| Subagent | 子 transcript + `agent-*.meta.json`（agentType/name/description/model/spawnDepth） |
| Error / Compaction / Cost | `tool_result.is_error`；`system.compact_boundary`；`cost-state`（totalCostUSD / modelUsage） |

**注意**：transcript 是 Claude Code 的**内部格式**（官方文档明说 internal），升级可能变；解析器需要容错 + 回归测试。它拿不到 `ttft`、`gen_ai.*` 标准属性，也拿不到 `query_source` 之外的 OTel 资源属性——所以它是 M0 的快速通道，不是长期采集通道。

实现见 `apps/viewer/`：零依赖 Node 服务 + 单页时间线（Gantt）+ 详情面板，支持「压缩空闲」、筛选、缩放、Turn 聚焦、深链；`/api/session/:id/bundle` 输出符合 `schemas/trace.schema.json` 的 Trace Bundle（已用 ajv 校验通过 4 个真实会话）。

---

## 5. 存储与查询

### 5.1 后端选型对比

| 方案 | 本地开发 | Trace 查询 | 成本 | Eval 回捞 | 结论 |
|---|---|---|---|---|---|
| **Jaeger** | 单容器，UI 好 | 按 traceID/服务/标签；依赖存储（Badger/Cassandra/ES/ClickHouse，v2 基于 OTel Collector 架构） | 中 | ❌ 弱：没有 SQL 聚合，导出数据集要逐条拉 | 只适合做「看 trace」的 UI，不适合做主库 |
| **Tempo** | 需要 Grafana + Tempo（+ 对象存储），偏重 | TraceQL 强；但大范围扫描/导出受限于 API | 中（对象存储便宜） | ⚠️ 中：TraceQL 能查，但批量抽数据集/做聚合统计不顺手 | 团队已用 Grafana 时的备选 |
| **ClickHouse + OTel** | **单容器**，docker compose 友好 | **SQL 全能力**：按 agent/model/版本/成本/耗时聚合，任意筛选 | **低**（列存压缩高） | ✅ **强**：`INSERT INTO dataset SELECT ... FROM agentlens_spans WHERE ...` 一条 SQL 出数据集 | **推荐主库** |
| **SQLite/DuckDB（本地轻量模式）** | 零依赖 | 中（单机够用） | 极低 | 中 | 可作为「无 Docker」降级模式，M4 再考虑 |

**推荐：ClickHouse 作为主存储**，理由：
1. Eval 数据回捞是核心需求，ClickHouse 的 SQL 聚合/导出最顺手。
2. 单容器本地启动，`docker compose up` 即可；不需要额外 UI 组件。
3. 原生 OTel schema（`otel_traces` / `otel_logs`），Collector 有官方 exporter。
4. 成本低，便于「全量留 trace + 长期留 eval 结果」。

**备选：Tempo**（团队已有 Grafana/Loki 时，用 Tempo 存 trace + Grafana 看板，AgentLens 只存归一化表与 eval 数据）；**Jaeger** 只作为可选的「OTel 原生 UI」挂载。

### 5.2 表设计（ClickHouse）

```sql
-- 1) Collector 直写（原始）
--    otel.otel_traces / otel.otel_logs / otel.otel_metrics（clickhouse exporter 自动建表）

-- 2) 归一化层
CREATE TABLE agentlens_traces (
  trace_id String, trace_group_id String, schema_version String,
  agent LowCardinality(String), agent_version String, model LowCardinality(String),
  session_id String, task_id Nullable(String), dataset_item_id Nullable(String),
  experiment_id Nullable(String), variant Nullable(String),
  repo_url Nullable(String), git_sha Nullable(String), env_fingerprint String,
  started_at DateTime64(3), ended_at DateTime64(3), duration_ms UInt32,
  status LowCardinality(String), turns_count UInt16, llm_calls_count UInt16,
  tool_calls_count UInt16, errors_count UInt16,
  tokens_input UInt32, tokens_output UInt32, tokens_cache_read UInt32,
  tokens_cache_write UInt32, tokens_reasoning UInt32,
  cost_usd Float64, cost_source LowCardinality(String),
  root_span_ids Array(String), adapter_version String, ingested_at DateTime64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (agent, started_at, trace_id);

CREATE TABLE agentlens_spans (
  trace_id String, span_id String, parent_span_id String, kind LowCardinality(String),
  turn_index UInt16, seq UInt16, name String,
  tool_name LowCardinality(String), tool_category LowCardinality(String),
  model LowCardinality(String), provider LowCardinality(String),
  duration_ms UInt32, status LowCardinality(String), error_type LowCardinality(String),
  error_class LowCardinality(String),
  tokens_input UInt32, tokens_output UInt32, tokens_cache_read UInt32,
  tokens_cache_write UInt32, tokens_reasoning UInt32,
  cost_usd Float64, success Nullable(Bool),
  args_digest Nullable(String), args_ref Nullable(String),
  output_digest Nullable(String), output_ref Nullable(String),
  extra String, raw_ref Nullable(String), adapter_version String
) ENGINE = ReplacingMergeTree()
ORDER BY (trace_id, turn_index, seq, span_id);

CREATE TABLE agentlens_raw_events (
  event_id String, trace_id Nullable(String), span_id Nullable(String),
  agent LowCardinality(String), event_name String, ts DateTime64(3),
  payload String, ingested_at DateTime64(3)
) ENGINE = MergeTree()
ORDER BY (agent, ts, event_id)
TTL ts + INTERVAL 7 DAY;

-- 3) 评测层
CREATE TABLE agentlens_datasets (
  dataset_id String, version UInt32, name String, item_count UInt32,
  content_hash String, created_at DateTime64(3)
) ENGINE = ReplacingMergeTree() ORDER BY (dataset_id, version);

CREATE TABLE agentlens_dataset_items (
  dataset_id String, version UInt32, item_id String, task String,
  repo_url String, git_sha String, setup_cmd Nullable(String),
  success_spec String, constraints String, tags Array(String), meta String
) ENGINE = ReplacingMergeTree() ORDER BY (dataset_id, version, item_id);

CREATE TABLE agentlens_eval_runs (
  run_id String, experiment_id Nullable(String), variant Nullable(String),
  dataset_id String, dataset_version UInt32, agent String, agent_version String,
  model String, config_hash String, started_at DateTime64(3), ended_at DateTime64(3),
  status LowCardinality(String), git_sha String
) ENGINE = ReplacingMergeTree() ORDER BY (run_id);

CREATE TABLE agentlens_eval_results (
  run_id String, item_id String, repeat_idx UInt8, trace_id Nullable(String),
  passed Bool, score Float64, metrics String, grader_versions String,
  artifacts_ref Nullable(String), error Nullable(String)
) ENGINE = ReplacingMergeTree() ORDER BY (run_id, item_id, repeat_idx);

CREATE TABLE agentlens_baselines (
  baseline_id String, dataset_id String, dataset_version UInt32,
  agent String, model String, run_id String, metrics String,
  created_at DateTime64(3), created_by String, note String
) ENGINE = ReplacingMergeTree() ORDER BY (baseline_id);
```

### 5.3 本地开发形态（Docker Compose）

```yaml
# deploy/docker-compose.yaml
services:
  clickhouse:
    image: clickhouse/clickhouse-server:24.x
    ports: ["8123:8123", "9000:9000"]
    volumes: ["./clickhouse/init.sql:/docker-entrypoint-initdb.d/init.sql"]
  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.1xx
    command: ["--config=/etc/otelcol/config.yaml"]
    volumes: ["../collectors/otel-collector.yaml:/etc/otelcol/config.yaml"]
    ports: ["4317:4317", "4318:4318"]
    depends_on: [clickhouse]
  agentlens-api:
    build: ../   # agentlens serve --port 8787
    ports: ["8787:8787"]
    environment: [CLICKHOUSE_URL=http://clickhouse:8123]
  agentlens-normalizer:
    build: ../
    command: ["agentlens", "normalize", "--watch"]
    depends_on: [clickhouse]
  # 可选：jaeger-ui（只读查看 OTel 原生 trace）
  # jaeger:
  #   image: jaegertracing/jaeger:2.x
  #   ports: ["16686:16686"]
```

### 5.4 查询 / 回放 / 导出 接口设计

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/traces?agent=&model=&status=&since=&until=&min_cost=&task_id=&limit=&cursor=` | 列表（分页） |
| GET | `/v1/traces/{trace_id}` | 归一化全量（turns/spans/tokens/cost） |
| GET | `/v1/traces/{trace_id}/replay` | 时间线回放（按 seq 还原 prompt→llm→tool→result） |
| GET | `/v1/traces/{trace_id}/raw` | 原始事件（受 `include_content` 控制） |
| GET | `/v1/traces/{trace_id}/export?format=jsonl` | 导出 |
| POST | `/v1/datasets` / `POST /v1/datasets/{id}/items` | 建数据集 / 加用例 |
| POST | `/v1/datasets/{id}/items:from-traces` | 从 trace 抽用例（`{trace_ids:[...], extract: "task+repo+success"}`） |
| POST | `/v1/eval/runs` | 启动评测（异步，返回 run_id） |
| GET | `/v1/eval/runs/{run_id}` | 进度 + 结果 |
| GET | `/v1/eval/runs/{run_id}/report?format=md\|json` | 报告 |
| POST | `/v1/experiments` | 创建 A/B 实验 |
| GET | `/v1/experiments/{id}/report` | 对比报告（含 CI/p 值） |
| POST | `/v1/gate/check` | 门禁判定（返回 `{pass, checks[], exit_code}`） |
| POST | `/v1/baselines` | 设置基线 |

**导出 Eval 数据集的 SQL 思路**：从 `agentlens_traces` + `agentlens_spans` 按 `task_id` / `experiment_id` 过滤，抽 `user_prompt`、工具序列、最终 diff、测试结果，组装成 dataset item（见 6.1）。

---

## 6. Eval Pipeline 设计

### 6.1 数据集格式（`datasets/<name>/<version>/items.jsonl` 或 YAML）

```yaml
- id: fix-null-deref-001
  task: |
    修复 src/utils/parse.ts 中 parseConfig 在空输入时抛 TypeError 的问题，
    并补充对应单测。不要修改 package.json。
  repo:
    url: https://github.com/example/app
    commit: 9f3c2ab
  setup:
    cmd: "npm ci"
    timeout_s: 300
  success:                       # 规则断言（全部满足才算 passed）
    - type: command
      run: "npm test -- --run tests/parse.test.ts"
      expect_exit: 0
    - type: git_diff
      must_touch: ["src/utils/parse.ts", "tests/parse.test.ts"]
      forbid_touch: ["package.json", "package-lock.json"]
      max_changed_lines: 200
    - type: no_secret
      patterns: ["sk-[A-Za-z0-9]{20,}", "ghp_[A-Za-z0-9]{20,}"]
  constraints:
    max_cost_usd: 1.50
    max_duration_s: 600
    max_tool_calls: 80
    max_turns: 20
  graders: [rule, llm_judge:code_quality]
  tags: [bugfix, typescript]
  source_trace_id: null          # 可从线上 trace 固化为用例
```

**数据集版本**：`content_hash = sha256(规范化后的 items)`；`dataset_id@version` 一旦发布不可变，改动用新版本。

### 6.2 评分器类型

| 类型 | 输入 | 输出 | 适用 |
|---|---|---|---|
| **rule-based** | artifacts（exit code、测试输出、git diff、文件列表、trace 统计） | `{pass, score, evidence}` | 结果正确性、约束（成本/时长/工具数）、禁止改动、密钥泄漏 |
| **llm_judge（pointwise）** | 任务 + 最终 diff + 可选轨迹摘要 + rubric | `{score 1-5, rationale, evidence}` | 代码质量、可维护性、是否遵循指令 |
| **llm_judge（pairwise）** | 同任务 A/B 两份输出 | `{winner: A\|B\|tie, confidence}` | A/B 对比；需**位置去偏**（交换 A/B 各评一次） |
| **trajectory_judge** | 完整工具序列 + 入参摘要 + 错误 | `{score, issues[]}` | 过程质量：是否先读后改、是否循环、是否验证、参数是否合法、是否冗余调用 |

**trajectory_judge 的规则子项（可先规则化，再让 LLM 补充）**：
- `tool_sequence`: 期望顺序（如 `read → edit → test`）的编辑距离 / LCS 匹配率。
- `arg_validity`: 工具入参是否合法（文件存在、命令可解析、路径在 repo 内）。
- `loop_detection`: 相同 `(tool_name, args_digest)` 连续出现 ≥3 次判为循环。
- `error_recovery`: 工具报错后是否在 N 步内换策略。
- `verification`: 是否在修改后运行了测试/构建。
- `efficiency`: 工具调用数 / 最小必要步数。

**评分维度（报告固定列）**：`success_rate`、`pass_rate_by_tag`、`avg_cost_usd`、`avg_tokens`、`avg_duration_s`、`p95_duration_s`、`avg_tool_calls`、`tool_error_rate`、`avg_turns`、`llm_judge_score`、`trajectory_score`。

**LLM judge 的工程要求**：记录 `judge_model`、`judge_prompt_version`、`temperature=0`、`seed`；同一输入结果缓存（按 hash）；提供 calibration set（人工标注 20-30 条）验证 judge 与人的一致性（Cohen's kappa 粗算）。

### 6.3 执行器（Eval Runner）

```
agentlens eval run \
  --dataset coding-core@1 \
  --agent claude-code --agent-version 2.1.x \
  --model claude-sonnet-4-5 \
  --grader rule --grader llm_judge:code_quality \
  --concurrency 4 --repeats 1 \
  --out .agentlens/runs/2026-12-25-001
```

执行流程：
1. **准备**：拉取 dataset、解析 items、生成 `run_id`、`config_hash`（agent 版本 + model + prompt/配置 + 镜像 digest）。
2. **每 case 一个容器**：
   - 镜像：`agentlens/runner-<lang>:latest`（预装 git/node/python + agent CLI）
   - 挂载：`repo@commit` 的只读快照 → 拷贝到 `/workspace`
   - 环境变量：`OTEL_*`、`TRACEPARENT`（由 runner 生成 run span 的 traceparent）、`agentlens.task_id`、`agentlens.experiment_id`、`agentlens.variant`
   - 命令：`claude -p "<task>" --output-format json` 或 `opencode run "<task>"`
   - 超时：`constraints.max_duration_s`；超时 kill 并标 `timeout`
   - 网络：默认只允许 OTLP Collector + 包镜像（若 setup 需要）；**禁止访问外网 LLM 之外的地址**（按需）
   - 产物：`git diff`、`git status`、测试输出、agent 最终输出、trace_id（从 traceparent 或 trace 查询反查）
3. **并发**：信号量控制 `--concurrency`；每 case 独立容器/工作目录，互不干扰；失败重试只对**基础设施错误**（容器启动失败、网络超时）重试 1 次，模型错误不重试。
4. **评分**：先 rule grader（快、确定），再 LLM judge（慢、可缓存）；结果写 `agentlens_eval_results`。
5. **报告**：`agentlens eval report <run_id>` → Markdown（表格 + 失败用例列表 + 成本汇总）。

**隔离与可复现**：
- `env_fingerprint = sha256(image_digest + lockfile_hash + agent_version + model + agent_config_hash)`；
- 同一 dataset + 同一 config 的两次 run 应产出可比的指标；`temperature` 若 agent 不支持设置则记录 `non_deterministic=true`，用 `repeats` 平均。

---

## 7. A/B Testing 设计

### 7.1 实验定义（`experiments/<name>.yaml`）

```yaml
experiment_id: exp-2026-12-25-model-sonnet-vs-opus
dataset: coding-core@1
repeats: 2                      # 每个 item 每组跑几次（降低方差）
concurrency: 4
variants:
  A:
    agent: claude-code
    agent_version: "2.1.x"
    model: claude-sonnet-4-5
    config: { effort: medium }
  B:
    agent: claude-code
    agent_version: "2.1.x"
    model: claude-opus-4-5
    config: { effort: medium }
# 也可做跨 agent：A=claude-code, B=opencode
allocation: paired              # paired（同一 item 两组都跑）| independent
primary_metric: success_rate
guardrails:
  max_cost_increase_pct: 30
  max_p95_latency_increase_pct: 25
```

### 7.2 任务分配与可复现

- **配对设计（paired，默认）**：同一 dataset item 在 A、B 两组各跑 `repeats` 次；同一 item 的 A/B 使用**同一 repo commit、同一容器镜像、同一 seed（若支持）**。
- **顺序随机化**：A/B 执行顺序随机（避免缓存/预热偏差），记录 `order`。
- **环境一致**：`env_fingerprint` 必须一致，否则报告标 `invalid_env`。
- **独立设计（independent）**：仅当无法配对（如线上流量）时使用，样本量要求更大。

### 7.3 指标计算

| 指标 | 计算 | 统计方法 |
|---|---|---|
| `success_rate` | passed / total | 配对二值 → **McNemar 检验**（精确二项检验，小样本友好）；报告差值 + 95% CI |
| `avg_cost_usd` / `avg_tokens` / `avg_duration_s` / `avg_tool_calls` | 均值 | 配对差值 → **paired bootstrap**（10,000 次重采样）95% CI |
| `p95_duration_s` | 分位数 | bootstrap CI |
| `tool_error_rate` | 错误工具调用 / 总工具调用 | 配对 bootstrap |
| `llm_judge_score` | 均值 | 配对 bootstrap；pairwise 用胜率 + Wilson CI |
| 翻转分析 | A 通过 B 失败 / A 失败 B 通过 | 列出 `regressions[]` 与 `improvements[]` |

**显著性说明（简单可行版）**：
- 二值成功率：`b = A通过B失败数`，`c = A失败B通过数`，McNemar 精确检验 `p = 2 * Σ_{k=0}^{min(b,c)} C(b+c,k) 0.5^(b+c)`（双侧）。
- 连续指标：bootstrap 差值 CI；CI 不含 0 视为显著。
- 样本量提示：detect 10pp 差异、power 0.8、α=0.05 → 配对样本约需 100+ 对；MVP 先跑 30 items × 2 repeats，报告 CI 并标注 `underpowered: true`，**不要在小样本上宣称显著**。

### 7.4 对比报告字段

```yaml
experiment_id: exp-...
dataset: coding-core@1 (hash: abc123)
n_items: 30
repeats: 2
n_pairs: 60
env_fingerprint: sha256:...
generated_at: 2026-12-25T10:00:00+08:00
valid: true
summary:
  success_rate: { A: 0.63, B: 0.72, delta: +0.09, ci95: [+0.02, +0.17], p_value: 0.041, method: mcnemar_exact }
  avg_cost_usd: { A: 0.42, B: 0.71, delta: +0.29, ci95: [+0.25, +0.33], pct: +69% }
  avg_tokens:   { A: 18200, B: 24100, delta: +5900, ci95: [...] }
  avg_duration_s: { A: 48.2, B: 61.7, delta: +13.5, ci95: [...] }
  p95_duration_s: { A: 102.0, B: 140.0 }
  avg_tool_calls: { A: 14.2, B: 16.8 }
  tool_error_rate: { A: 0.06, B: 0.05 }
  llm_judge_score: { A: 3.8, B: 4.1 }
verdict: B_wins_on_success_but_costs_more
guardrails:
  - { name: max_cost_increase_pct, threshold: 30, actual: 69, passed: false }
flips:
  improvements: [fix-null-deref-003, ...]
  regressions:  [refactor-api-002, ...]
by_tag:
  bugfix: { A: 0.70, B: 0.80 }
  refactor: { A: 0.50, B: 0.60 }
artifacts:
  report_md: .agentlens/experiments/exp-.../report.md
  traces: [ ... ]
```

---

## 8. Regression Gate

### 8.1 CI 接入方式

**GitHub Action（示例）**：

```yaml
name: agentlens-gate
on:
  pull_request:
    paths: ["prompts/**", "agents/**", "agentlens/**"]
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Start AgentLens
        run: agentlens collect up --detach
      - name: Run eval on candidate
        run: |
          agentlens eval run --dataset coding-core@1 \
            --agent claude-code --model ${{ vars.MODEL }} \
            --out .agentlens/runs/pr-${{ github.sha }}
      - name: Gate
        run: |
          agentlens gate check \
            --baseline baseline:main \
            --candidate .agentlens/runs/pr-${{ github.sha }} \
            --config gate.yaml \
            --report gate-report.md
      - uses: marocchino/sticky-pull-request-comment@v2
        if: always()
        with: { path: gate-report.md }
```

- **GitLab CI**：同构，`script: agentlens gate check ...`，用 `artifacts:reports` 上传报告。
- **本地**：`agentlens gate check --baseline baseline:main --candidate latest` 也可在 pre-push hook 跑。
- 退出码：`0` pass / `2` 阈值失败 / `3` 环境无效（如 baseline 缺失）/ `4` 执行错误。

### 8.2 基线管理

- 基线 = 某次 `eval run` 的指标快照 + 元数据（dataset 版本、agent/model、config_hash、run_id）。
- 存储：`agentlens_baselines` 表 + 可导出为 git 跟踪的 `baselines/<name>.json`（便于 code review）。
- 更新：`agentlens gate baseline set --name main --run <run_id>`；**只在主干合并后由 CI 自动更新**，PR 不可改基线。
- 基线按维度隔离：`(dataset_id@version, agent, model)`；换模型/数据集不自动继承基线。

### 8.3 阈值示例（`gate.yaml`）

```yaml
gate:
  dataset: coding-core@1
  min_items: 30
  metrics:
    success_rate:
      direction: higher
      max_drop_abs: 0.03          # 相对基线下降超过 3pp 失败
      min_absolute: 0.55          # 绝对值低于 55% 失败
    avg_cost_usd:
      direction: lower
      max_increase_pct: 20
    p95_duration_s:
      direction: lower
      max_increase_pct: 25
    tool_error_rate:
      direction: lower
      max_absolute: 0.10
  flakiness:
    quarantine: [flaky-task-007]  # 已知不稳定用例，不计入门禁
    retries_on_fail: 1
  on_fail: block                  # block | warn
  allow_override_label: agentlens-override
```

### 8.4 失败阻断与回退策略

1. **阻断**：`on_fail: block` 时返回退出码 2，CI 红；PR 评论列出失败项、下降幅度、回归用例（`regressions[]`）及对应 trace 链接。
2. **Override**：PR 打 `agentlens-override` 标签 + 填写理由 → gate 降级为 warn，但**记录到审计表**（谁、何时、理由、指标差）。
3. **基线回退**：若新基线导致大面积失败，`agentlens gate baseline set --name main --run <old_run_id>` 回滚基线；同时 `agentlens eval run` 复跑确认。
4. **Flaky 处理**：对失败用例自动 `--retries-on-fail 1` 复跑；仍不稳定则进入 quarantine 列表并要求人工标注，**不静默忽略**。
5. **告警**：gate 失败 / 基线异常（如成功率骤降 >15pp）→ 可选 webhook（Slack/飞书/钉钉）；MVP 只输出到 stdout + PR 评论。
6. **成本门禁**：`avg_cost_usd` 超阈值同样阻断（防止「成功率涨 1pp 成本涨 70%」）。

---

## 9. 里程碑与排期

> 假设：2–3 人（1 后端/基础设施 + 1 全栈/前端 + 0.5 评测/算法），每周 5 个工作日。

| 里程碑 | 周期 | 目标 | 交付物 | 验收标准 |
|---|---|---|---|---|
| **M0 调研 spike** | 1 周 | 验证两端数据能否落到 ClickHouse | `spikes/` 脚本、实测报告 | ① Claude Code 开启 traces 后，Collector 收到 `claude_code.interaction`/`llm_request`/`tool` span 并写入 ClickHouse；② OpenCode 用社区插件（或最小自研插件）产出 llm/tool span；③ 同一命令的 trace 能被 `SELECT` 查出 |
| **M1 Trace 闭环** | 2–3 周 | 采集→归一化→查询→回放 | schema v0、collector 配置、normalizer、API、CLI `collect/traces`、最小 UI | ① `agentlens collect up && agentlens collect install --agent claude-code` 后一次 `claude -p "..."` 在 `agentlens traces list` 出现；② `traces show` 展示 turn/llm/tool/token/cost/error；③ `traces replay` 能按时间线还原；④ OpenCode 同样跑通；⑤ 脱敏默认生效（无明文 prompt） |
| **M2 Eval MVP** | 2–3 周 | 数据集 + grader + runner + 报告 | dataset 格式、rule/llm_judge grader、容器 runner、`agentlens eval run/report` | ① 3 个 demo 任务在 Claude Code 与 OpenCode 上各跑通并产出并排对比表（**MVP 最小闭环**）；② rule grader 结果可复现（同 run 重跑一致）；③ 报告含 success_rate/cost/duration/tool_calls；④ 失败用例可点进 trace |
| **M3 A/B + Gate** | 2 周 | 实验对比 + CI 门禁 | `agentlens ab run/report`、`agentlens gate check`、GitHub Action、baseline 管理 | ① 一次 A/B（同 agent 不同模型 或 双 agent）产出含 CI/p 值的报告；② gate 在 PR 上能阻断（exit 2）并评论；③ baseline set/rollback 可用；④ 30 items × 2 repeats 在 30 分钟内跑完（并发 4） |
| **M4 平台化** | 4 周+ | 多 agent、看板、插件生态、权限 | UI（trace 搜索/对比/趋势）、成本看板、更多 adapter（Codex/Cursor 等）、内容权限、TTL 策略、Docker 一键部署 | ① 新增一个 agent adapter ≤ 3 天；② UI 可按 agent/model/版本过滤并看趋势；③ 内容读取有权限控制与审计；④ 文档 + 示例仓库可让外部用户 10 分钟跑通 |

**关键路径**：M0 的 Claude Code traces 实测 → M1 normalizer 字段映射 → M2 runner 的容器隔离与 traceparent 关联 → M3 统计与门禁。

---

## 10. 风险与开放问题

### 10.1 技术风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| Claude Code traces 仍是 **beta**，span 名/属性可能变 | normalizer 失效 | adapter 版本化 + 原始事件兜底 + 集成测试锁版本（CI 里跑固定版本） |
| Claude Code 详细内容属性（`new_context`、`tool_input` 等）只在 detailed beta 且不在稳定 schema | 无法稳定拿到 prompt/工具入参 | 不依赖；用 `OTEL_LOG_*` gate 拿稳定内容属性；必要时读 `~/.claude/projects/*/*.jsonl` transcript【需验证格式与可用性】 |
| OpenCode V2 插件 API / 事件模型仍在演进 | 插件频繁改 | 薄插件 + 事件归一化层；同时兼容社区插件命名；锁 OpenCode 版本做回归测试 |
| 一个 session 多个 turn 是多个 OTel trace | 无法直接按 trace 查「一次任务」 | AgentLens 自定义 trace 聚合（trace_group_id / session_id） |
| OTel 属性 64KB 限制 / Collector 处理 | 大内容被截断 | raw_events 存原文（file backup 或直写），归一化表只存 digest/ref |
| `tail_sampling` 在水平扩展时需按 traceID 路由 | 采样错误 | MVP 单实例；扩展时用 loadbalancing exporter【需验证】 |
| Eval 任务非确定性（LLM 随机性、环境差异） | 结果不可比 | `repeats` + `env_fingerprint` + 配对设计 + 报告标注 `underpowered` |
| 容器隔离/安全（agent 可执行任意命令） | 宿主机风险 | 容器内非 root、只读挂载、网络白名单、超时、资源限制；不在宿主直接跑 eval |

### 10.2 数据风险

| 风险 | 缓解 |
|---|---|
| Prompt / 代码 / 密钥泄漏进 trace | 默认脱敏 + 双保险（agent gate + collector redaction）+ 密钥正则扫描 + 内容 TTL 7 天 |
| PII（邮箱、用户名、路径） | 删除 `user.email` 等属性；路径归一化；`/Users/<name>` 替换 |
| 存储膨胀 | 采样 + TTL + 内容截断 + ClickHouse 压缩；raw 与归一化分离 |
| 合规（数据不出域） | 本地优先；无云端依赖；导出需显式操作；可配置禁用内容捕获 |

### 10.3 生态兼容风险

| 风险 | 缓解 |
|---|---|
| Claude Code managed settings 锁定 OTLP 目标，个人无法改 | 安装时检测并提示；支持 `OTEL_RESOURCE_ATTRIBUTES` 自定义属性；文档说明企业部署方式 |
| OpenCode 无官方 OTel，社区插件质量参差 | 自维护插件 + 兼容社区命名 + 版本矩阵测试 |
| 竞品（Langfuse/Phoenix）快速补齐 coding agent 能力 | 差异化聚焦「双端对比 + 门禁 + 本地优先」；保持 OTel 兼容以便数据可迁移 |
| 其他 coding agent（Codex、Cursor、Gemini CLI）格式不同 | adapter 插件化，M4 再扩 |

### 10.4 开放问题（需在 M0 验证）

1. Claude Code 当前版本（v2.1.3xx）traces 在 `-p` 模式下是否完整产出 interaction / llm_request / tool 三类 span？`TRACEPARENT` 注入是否稳定把 interaction 挂到 runner span 下？
2. Claude Code `OTEL_LOG_TOOL_CONTENT=1` 下 `tool.output` span event 的实际大小与截断行为；`diff` 是否可用于 grader？
3. OpenCode V2 插件 `ctx` 能拿到哪些事件与 payload 字段？`session.step.*` 是否包含 token/cost？`permission.*` 的字段？
4. OpenCode 是否有内置 session 存储（可离线回捞原始消息）？`opencode run` 是否有 JSON 输出可拿到 sessionID？
5. 社区插件 `@devtheops/opencode-plugin-otel` 2.x 与 OpenCode V2 当前版本的兼容性；其 `OPENCODE_CAPTURE_PROMPT_IN_LOGS` 实际捕获范围。
6. ClickHouse exporter 的 `otel_traces` 表 schema 与我们的 normalizer 查询性能（按 trace_id 查、按时间范围聚合）。
7. LLM judge 的成本与一致性：用哪个 judge 模型、是否需要本地模型、calibration 集怎么建。
8. Claude Code 的 cost 字段在第三方模型/代理下是否仍准确（`api_request.cost_usd` 是否只对 Anthropic 模型有效）。

---

## 附录 A：最小目录结构建议

```
AgentLens/
├── README.md
├── docs/
│   ├── AgentLens-开发方案.md        # 本文
│   ├── schema.md                    # 统一 Trace Schema 详细定义
│   └── research-notes.md            # 调研原始记录
├── cmd/                             # 若用 Go：CLI 入口；若用 TS：见 packages/cli
├── packages/                        # TS monorepo（pnpm workspace）
│   ├── cli/                         # agentlens CLI
│   │   └── src/commands/{collect,traces,dataset,eval,ab,gate}.ts
│   ├── core/                        # schema 类型、adapter 接口、统计
│   │   └── src/{schema,adapters/claudecode,adapters/opencode,stats}/
│   ├── normalizer/                  # otel_* → agentlens_*
│   ├── api/                         # Query API (Hono/Fastify)
│   ├── runner/                      # Eval Runner（容器编排）
│   ├── graders/                     # rule / llm_judge / trajectory_judge
│   └── ui/                          # 最小只读页（Vite + React）
├── plugins/
│   └── opencode-agentlens/          # OpenCode V2 插件（TS）
├── collectors/
│   └── otel-collector.yaml
├── deploy/
│   ├── docker-compose.yaml
│   └── clickhouse/init.sql
├── schemas/
│   ├── trace.schema.json
│   └── dataset.schema.json
├── examples/
│   ├── datasets/coding-core/1/items.yaml
│   ├── experiments/sonnet-vs-opus.yaml
│   └── gate.yaml
├── tests/
│   ├── fixtures/                    # 录制好的 OTLP payload（脱敏）
│   └── integration/                 # 端到端：collector → clickhouse → normalizer
└── .github/workflows/
    └── agentlens-gate.yaml
```

**语言选型取舍**：
- **TypeScript monorepo（推荐）**：OpenCode 插件必须 TS；UI 同栈；OTel JS SDK 成熟；ClickHouse 有官方 JS client；MVP 迭代最快。
- **Go（备选）**：单二进制分发、与 OTel Collector 同栈、并发执行器强；但 OpenCode 插件仍需 TS，等于两套语言。
- **Python（备选）**：评测/数据科学生态好；但 CLI 分发与并发容器编排不如前两者。
- **结论**：MVP 用 **TS monorepo**；若 M4 需要单二进制分发，再把 CLI/core 迁 Go（schema 与 API 保持不变）。

---

## 附录 B：核心 CLI 草案

```bash
# 1) 启动本地栈（collector + clickhouse + api + normalizer）
agentlens collect up [--detach] [--with-ui]
agentlens collect down
agentlens collect status

# 2) 接入 agent
agentlens collect install --agent claude-code [--scope user|project] [--dry-run]
agentlens collect install --agent opencode   [--scope global|project]
agentlens collect doctor            # 检查：collector 可达、env 正确、版本满足、脱敏生效

# 3) Trace 查询 / 回放 / 导出
agentlens traces list --agent claude-code --since 1h --status error --limit 20
agentlens traces show <trace_id> [--json]
agentlens traces replay <trace_id> [--include-content]
agentlens traces export <trace_id> --format jsonl --out trace.jsonl
agentlens traces compare <trace_a> <trace_b>      # 两条 trace 并排 diff

# 4) 数据集
agentlens dataset create coding-core --version 1
agentlens dataset add coding-core@1 --file items.yaml
agentlens dataset from-traces coding-core@1 --trace <trace_id> --task "..." --success-cmd "npm test"
agentlens dataset list
agentlens dataset validate coding-core@1

# 5) Eval
agentlens eval run --dataset coding-core@1 \
  --agent claude-code --model claude-sonnet-4-5 \
  --grader rule --grader llm_judge:code_quality \
  --concurrency 4 --repeats 1 \
  --out .agentlens/runs/001
agentlens eval run --dataset coding-core@1 --agent opencode --model claude-sonnet-4-5 --out .agentlens/runs/002
agentlens eval report .agentlens/runs/001 [--format md|json]
agentlens eval compare .agentlens/runs/001 .agentlens/runs/002   # 双端同任务对比

# 6) A/B
agentlens ab run --experiment experiments/sonnet-vs-opus.yaml
agentlens ab report exp-2026-12-25-model-sonnet-vs-opus [--format md|json]

# 7) Gate
agentlens gate baseline set --name main --run .agentlens/runs/001
agentlens gate baseline show --name main
agentlens gate check --baseline baseline:main --candidate .agentlens/runs/002 --config gate.yaml
agentlens gate check --baseline baseline:main --candidate latest --config gate.yaml --override-reason "..."

# 8) 运维
agentlens normalize --watch          # 归一化守护
agentlens serve --port 8787          # API
agentlens prune --raw-days 7 --trace-days 90
```

**`agentlens eval compare` 输出示例（MVP 最小闭环的验收物）**：

```
Dataset: coding-core@1 (3 items)   Run A: claude-code 2.1.x / sonnet   Run B: opencode 2.x / sonnet
┌────────────────────┬──────────┬──────────┬─────────┐
│ metric             │ A        │ B        │ delta   │
├────────────────────┼──────────┼──────────┼─────────┤
│ success_rate       │ 66.7%    │ 66.7%    │ 0.0pp   │
│ avg_cost_usd       │ 0.42     │ 0.38     │ -9.5%   │
│ avg_duration_s     │ 48.2     │ 61.7     │ +28.0%  │
│ avg_tool_calls     │ 14.2     │ 16.8     │ +18.3%  │
│ tool_error_rate    │ 6.0%     │ 5.0%     │ -1.0pp  │
│ avg_tokens         │ 18,200   │ 24,100   │ +32.4%  │
└────────────────────┴──────────┴──────────┴─────────┘
Per-item: fix-null-deref-001  A=PASS B=PASS | refactor-api-002 A=FAIL B=PASS | ...
```

---

## 附录 C：配置文件示例

**`agentlens.yaml`（项目级）**

```yaml
project: my-team-agentlens
storage:
  clickhouse_url: http://localhost:8123
  database: otel
collector:
  endpoint: http://localhost:4318
  protocol: http/protobuf
privacy:
  capture_content: false          # 默认不捕获明文
  raw_retention_days: 7
  trace_retention_days: 90
eval:
  default_concurrency: 4
  judge_model: claude-sonnet-4-5
  judge_prompt_version: v1
gate:
  config: gate.yaml
```

**`gate.yaml`** 见 8.3；**`experiments/*.yaml`** 见 7.1；**dataset items** 见 6.1。

---

## 附录 D：M0 验证清单（拿到就能开工）

- [ ] Claude Code：`CLAUDE_CODE_ENABLE_TELEMETRY=1 CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1 OTEL_TRACES_EXPORTER=otlp OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` 跑 `claude -p "..."`，确认 ClickHouse `otel_traces` 有 `claude_code.interaction` / `llm_request` / `tool` / `tool.execution` span，记录实际 span 名与属性全集。
- [ ] 确认 `TRACEPARENT` 环境变量能被 `-p` 模式读取（interaction span 的 parent 是外部 span）。
- [ ] 确认 `OTEL_LOG_TOOL_DETAILS=1` / `OTEL_LOG_TOOL_CONTENT=1` 下 `tool.output` span event 的实际字段与大小。
- [ ] OpenCode：装社区插件 `@devtheops/opencode-plugin-otel`（或最小自研插件），跑一个任务，确认 span/事件名、token/cost 字段、`OPENCODE_TRACEPARENT` 是否生效。
- [ ] 确认 OpenCode 插件 `ctx` 暴露的事件清单与 payload（V2 文档 + 实测）。
- [ ] Collector → ClickHouse 写入延迟与表结构；normalizer 查询性能。
- [ ] 脱敏验证：默认配置下 `otel_traces` 中不出现明文 prompt / 邮箱 / 密钥。
