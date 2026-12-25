# AgentLens JSON Schemas

机器可读版《AgentLens 开发方案》第 3 节（统一 Trace Schema）与第 6.1 节（数据集格式）。

| 文件 | 内容 |
|---|---|
| `common.schema.json` | 公共定义：`digest`、`ref`、`timestamp`、`tokens`、`cost`、`agent`、状态/错误/工具分类枚举 |
| `trace.schema.json` | **Trace Bundle**（导出/API 形态）：`session?` + `trace` + `turns[]` + `spans[]`（`llm_call` / `tool_call` / `retrieval` 判别联合）+ `errors[]` |
| `dataset.schema.json` | 数据集 items 文件（数组）：`repo` / `setup` / `success[]`（`command` / `git_diff` / `no_secret`）/ `constraints` |

## 约定

- JSON Schema Draft 2020-12；跨文件 `$ref` 用相对路径（`common.schema.json#/$defs/...`）。
- 字段名统一 snake_case。
- 所有实体 `additionalProperties: true`（前向兼容，adapter 新增字段不破坏校验）；根对象与 dataset item 为 `false`（抓拼写错误）。
- **Token 字段**：JSON 形态用嵌套对象 `tokens.{input,output,cache_read,cache_write,reasoning}`；ClickHouse 列形态扁平化为 `tokens_input` 等（见方案 §5.2）。Claude Code 的 `cache_creation_tokens` 统一映射为 `cache_write`。
- **内容不落归一化表**：明文只存 `agentlens_raw_events`，归一化行只带 `*_digest`（`sha256:<64 hex>`）与 `*_ref`（`raw_evt_*` / `raw:*`）。
- `trace` 是 AgentLens 的业务 trace（一次任务/会话运行），可跨多条 OTel trace；`root_span_ids` 指向每个 turn 的 OTel root span。

## 校验

```bash
# trace bundle
npx --yes ajv-cli@5 validate --spec=draft2020 --strict=false \
  -s schemas/trace.schema.json -r schemas/common.schema.json \
  -d examples/schemas/trace.bundle.example.json

# dataset
npx --yes ajv-cli@5 validate --spec=draft2020 --strict=false \
  -s schemas/dataset.schema.json -r schemas/common.schema.json \
  -d examples/datasets/coding-core/1/items.json
```

> `--strict=false` 仅用于忽略 ajv 对 `format: date-time` 的 strict 警告（ajv-cli 默认不带 ajv-formats）。若接入 CI 并需要校验时间格式，安装 `ajv-formats` 后去掉该参数。

## 示例

- `examples/schemas/trace.bundle.example.json` — 一条 Claude Code trace（1 turn / 1 llm_call / 1 retrieval / 1 tool_call）
- `examples/datasets/coding-core/1/items.json` — 2 个 dataset item

## 与方案文档的对应

| Schema | 方案章节 |
|---|---|
| `trace.schema.json#/$defs/trace` | §3.2 Trace |
| `trace.schema.json#/$defs/turn` | §3.2 Turn |
| `trace.schema.json#/$defs/llm_call` | §3.2 LLM Call |
| `trace.schema.json#/$defs/tool_call` | §3.2 Tool Call |
| `trace.schema.json#/$defs/retrieval` | §3.2 Retrieval |
| `trace.schema.json#/$defs/error` | §3.2 Error |
| `trace.schema.json#/$defs/session` | §3.2 Session（分组） |
| `dataset.schema.json` | §6.1 数据集格式 |
