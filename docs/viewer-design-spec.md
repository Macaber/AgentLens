# AgentLens Viewer 设计规格 v1

> 来源：Designer agent 设计评审（2026-12-25），已按此规格落地到 `apps/viewer/`。
> 适用范围：本地 viewer 三个视图（Trace / Context / Content），以及**后续正式产品页面**（OpenCode 双端对比、A/B 报告、回归门禁）复用的视觉语言。

## A. 设计方向

**像实验室仪器面板，而不是仪表盘皮肤**：深色冷灰底、发丝描边、颜色只用来编码数据，所有数字等宽对齐，一眼看出「哪里贵、哪里慢、哪里错」。

原则：

1. **颜色即数据，不做装饰**。结构、层级、分隔全部用灰阶 + 1px 发丝线；同一工具类别在 Trace / Context / Content 三处必须同色（Bash 永远橙）。
2. **三层表面，不叠阴影**：`bg-0`（底）→ `bg-1`（侧栏）→ `bg-2`（面板）→ `bg-3`（悬停）→ `bg-4`（选中）→ `bg-inset`（代码块）。阴影只允许在浮层（tooltip、<1440px 抽屉）。
3. **精确与估算必须一眼可分**：token 来自 usage 是精确值；内容体量按 `字符数 ÷ 4` 估算，一律加 `≈` + 斜纹纹理（`--hatch-est`）。
4. **一处选中，处处联动**：`state.selectedId` 是唯一真相，Trace 行 / Context 柱 / Content 块 / 详情抽屉共享同一个 spanId；深链 `#/s/<id>?view=context&span=<spanId>`。
5. **密度优先，但数字要能扫**：行高 24px、字号下限 11px、数字 `tabular-nums` + 右对齐 + 单位弱化。
6. **不隐藏信息，只分层**：摘要 → 展开 → 原始 JSON；截断的文本标出字符数并可展开。

复用槽位（后续页面用）：`--c-agent-claude`、`--c-agent-opencode`、`--c-variant-a/b`、`--c-pass`、`--c-fail`、`--c-delta-up/down`、`--c-gate-block`。

## B. Design tokens

### 表面 / 边框

| Token | Hex | 用途 |
|---|---|---|
| `--bg-0` | `#0a0c11` | 应用底 |
| `--bg-1` | `#0f1218` | 侧栏、appbar |
| `--bg-2` | `#141821` | 面板、时间线底 |
| `--bg-3` | `#1a1f2b` | hover、输入框 |
| `--bg-4` | `#212736` | 选中行 |
| `--bg-inset` | `#080a0e` | `pre` 代码块 |
| `--border-hairline` | `#1e2331` | 行分隔、缩进参考线 |
| `--border` | `#262c3c` | 面板边框 |
| `--border-strong` | `#343c52` | hover 边框、浮层 |
| `--border-focus` | `#5b6cff` | 焦点环 |

### 文字

`--text-hi #eef1f8`（标题/主数值）· `--text #d3d9e6`（正文）· `--text-muted #8b93a7`（次要）· `--text-dim #6e778c`（刻度/元信息）· `--text-faint #4d5568`（装饰）

### 强调

`--accent #6d7cff` · `--accent-hover #8693ff` · `--accent-soft rgba(109,124,255,.14)` · `--accent-line rgba(109,124,255,.45)` · `--accent-text #c2c9ff`

### 类别色

| Token | Hex | 对应 |
|---|---|---|
| `--c-turn` | `#5b6478` | Turn |
| `--c-llm` | `#7c8cff` | LLM 调用 |
| `--c-thinking` | `#a78bfa` | 思考 |
| `--c-shell` | `#f5a742` | Bash |
| `--c-read` | `#2dd4bf` | 读文件 |
| `--c-edit` | `#4ade80` | 改文件 |
| `--c-search` | `#38bdf8` | 搜索 |
| `--c-web` | `#60a5fa` | 联网 |
| `--c-agent` | `#f472b6` | 子代理 |
| `--c-skill` | `#c084fc` | Skill |
| `--c-mcp` | `#e879f9` | MCP |
| `--c-other` | `#94a3b8` | 其他工具 |

### 语义色 / Token 构成色

`--c-error #ef4444` · `--c-error-text #fca5a5` · `--c-error-bg rgba(239,68,68,.10)` · `--c-warn #f59e0b` · `--c-ok #34d399` · `--c-compact #fb923c` · `--hatch-est`（45° 斜纹）

`--tok-input #6366f1` · `--tok-cache-read #22d3ee` · `--tok-cache-write #a78bfa` · `--tok-output #34d399` · `--ctx-limit #ef4444` · `--ctx-warn #f59e0b`

内容类别：`--c-user #e2e8f0` · `--c-text #7c8cff` · `--c-tooluse #22d3ee` · `--c-system #7d879c` · `--c-tools #4f5768` · `--c-attach #a3a3a3`

### 字体 / 间距 / 圆角

- `--font-sans`: system-ui + PingFang SC；`--font-mono`: SF Mono / ui-monospace。
- 字号：11（轴/徽标）/ 12（表格/行）/ 13（正文）/ 14（面板标题）/ 16（KPI）/ 18（会话标题）/ 22（大 KPI）。
- 间距 4/8/12/16/20/24/32；圆角 3/6/10/14/pill；`--row-h 24px`（舒适 30）；`--label-w 320`；`--drawer-w 420`；`--appbar-h 48`。
- 阴影：`--shadow-1`（按钮/选中 tab）、`--shadow-2`（抽屉）、`--shadow-pop`（tooltip）。

## C. 页面框架

```
#app (grid: 280px | 1fr | auto)
├── aside#sidebar   280px  bg-1
├── main#main       appbar(48) + meta-strip(30) + view-scroll
└── aside#detail    420px  bg-2（<1440px 变 overlay）
```

- **Appbar**：`☰` 折叠侧栏 · 会话标题 + sessionId 短码 · 分段 tabs（Trace / Context / Content）· 复制深链 · 下载 bundle。
- **meta-strip**：路径（中间截断）· 时间范围 · 版本 · branch · model · 压缩次数。
- 路由：`#/s/<sessionId>?view=trace|context|content&span=<spanId>`；快捷键 `1/2/3` 切视图，`Esc` 关详情，`←/→` 在 Context 调用间切换。
- 侧栏：顶部紧凑时间范围预设（全部 / 今天 / 近 7 天 / 近 30 天，按浏览器本地时区自然日边界，选择持久化到 `localStorage`）与来源筛选 chips；按项目文件夹分组；每项 = 标题 + 元信息一行 + 2px token 构成微条 + 右侧总 token；错误时 6px 红点；选中用左侧 3px accent 竖条（不再整圈描边）；筛选后的会话数、项目数与来源计数同步更新，空结果给出明确空态。

## D. Trace 视图

- **摘要区**：metric 卡片含「工具调用」（非 Skill，`不含 Skill`）与「Skill 调用」（单列，副行注明 `合计 N 次 = Tool + Skill`）；下方为紧凑的**调用分布**条：左侧汇总 `Tool N（不含 Skill）· Skill N（单独计数）· 合计 N = Tool + Skill`，右侧按真实 toolName 列出非 Skill 工具的 pill 计数（缺失名称显示 `unknown`，虚线弱提示）；Skill 不出现在工具分布中，保持口径互斥。
- 行高 24px（Turn 28px）；缩进 16px/级 + 竖向参考线（`.tl-label::before` 用 `repeating-linear-gradient` + `--depth` 变量）。
- 行结构：`图标 + 名称/副行 + 右侧 耗时/token`；工具副行 = 分类 + 入参摘要；LLM 副行 = stop_reason + prompt。
- Bar：LLM 渐变高光；工具纯色按类别；子代理区间底 + 边框；Turn 上下虚线 + 左实线（不画满框）；压缩 = 2px 竖线；错误 = 行右侧红条 + 图标变红（不用 outline）。
- 轴：28px，刻度线 + 贯穿网格（`.tl-grid` 用 repeating-gradient，按 tick 间距）；空闲折叠后 gap 显示为 `⏸ 2.4m` 标签（最多 10 个，防重叠），tooltip 给区间。
- 控件：筛选 chips（全部/LLM/工具（非 Skill）/Skill/Bash/子代理/压缩/错误）、压缩空闲、缩放、适应、密度（紧凑/舒适）。
- 详情抽屉：badges → 3 个 KPI → `.dsec` 卡片（Token 构成 / 请求 / Thinking / 输出 / 入参 / 输出 / stderr），长文本默认折叠（`展开全部`），底部动作（在 Context / Content Map / Trace 中定位）。

## E. Context Window 视图

- 顶部 4 张 KPI：上下文峰值（第几次调用 · 占比/上限）、压缩次数（pre→post）、缓存命中率、平均 prompt。
- **跨调用增长**（手写 SVG 堆叠柱）：
  - Y 轴 0 → `yMax`（`min(模型上限, max(200k, maxPrompt×1.25))`），4 条网格线；上限超出视口时右上角注明 `模型上限 1.00M（超出视口）`。
  - 每根柱自下而上：`cache read`（青）→ `cache write`（紫）→ `input`（靛），全部为 usage 精确值。
  - 压缩事件：橙色竖带 + 顶部旗标 `⇲ 132k→24k`。
  - 峰值标注：`峰值 156.2k · 16%`。
  - 交互：hover tooltip（prompt/三段/输出/耗时/stop），点击选中该次调用并联动下方构成与详情抽屉。
- **单次调用构成**（左下面板）：
  - 第 1 层堆叠条：prompt 总量按「系统提示 / 工具定义 / 对话消息」的估算比例切分，叠斜纹；下方给精确的 cache read / write / input 拆分。
  - 第 2 层堆叠条 + 明细表：对话消息按 tool_result（按工具类别着色）/ thinking / text / tool_use / user / attachment 展开，列为 字符 / ≈tokens / 占比条 / %。
  - 口径：对话消息 = 该次调用之前累计的内容（transcript 无逐次快照）；估算 = 字符数 ÷ 4。
- **右侧固定开销**：系统提示（字符 ≈ tokens）、工具定义（字符 ≈ tokens，工具列表按体量排序 + 迷你条）、合计 × 调用次数 = 累计；本次调用元数据（model/querySource/stop_reason/effort/max_tokens/betas/requestId）。

## F. Content Map 视图

- 分两区：
  - **区 A 会话内容**（treemap 主体，去重统计）：用户输入 / 思考 / 助手文本 / 工具入参 / 工具输出（按工具类别细分）/ 附件。
  - **区 B 固定开销**（独立卡）：系统提示 + 工具定义，注明「每次调用都重复发送，× N 次 = 累计」——避免和区 A 混在一起得出「系统提示只占 1%」的错误结论。
- Treemap：squarified（约 50 行 JS），一级块 = 内容类别，`工具输出` 内部再切二级（Bash / 读文件 / …）；块背景 `rgba(color, .18)`、边框 `rgba(color, .45)`；面积足够才显示标签。
- 条形模式：每个类别一行，条内按二级类别分段着色。
- 点击色块 → 右侧明细列表（按体量降序：名称/时间、字符、≈tokens）；点击明细行 → 选中对应 span 并打开详情抽屉；`在 Trace 中查看` 跳转并滚动定位。
- 顶部 4 张 KPI：内容总量、最大类别、输出/输入比、内容条目数。

## G. 状态与降级

- 空态：无会话（`还没有找到会话` + 重新扫描）、搜索无结果、时间范围无结果（如「近 7 天」内没有会话）、无 shape 数据（Context 仍显示精确 token 增长，构成区给占位）、无内容快照、筛选 0 行、无工具调用、无压缩。
- 骨架屏：会话列表 6 项、详情 6 个 metric + 10 行（`sk` 动画）。
- 断点：≥1440 三栏常驻；1280–1439 抽屉 overlay；1100–1279 侧栏 220 + 标签列 220 + Context/Content 变单列；<1100 侧栏变抽屉（`☰` 打开）。
- 长文本：行内省略 + title；路径中间截断；`pre` max-height 240px 可展开；数字 <1000 整数、≥1000 `148.2k`、≥1e6 `1.23M`、估算加 `≈`。

## H. 微文案

- 品牌：`AgentLens` / `本地 trace 观察台`
- Tabs：`Trace`（执行时间线）· `Context`（上下文窗口）· `Content`（内容地图）
- 副标题：
  - Trace：一次会话的执行时间线。行 = span，条 = 时间占用；双击 Turn 行可聚焦该轮。
  - Context：每次 LLM 调用的 prompt 构成与增长。token 为 transcript 真实值；内容构成按字符数 ÷ 4 估算（≈）。
  - Content：这次会话的内容都花在哪了。体量按字符数 ÷ 4 估算，点击色块或明细行可定位到对应 span。
- 估算注脚：精确值来自 transcript 的 usage 字段；≈ 表示按字符数 ÷ 4 估算，用于相对比较。

## I. 实现映射

| 区块 | 主要类名 |
|---|---|
| Shell | `.appbar` `.crumb` `.meta-strip` `.view` `.view-sub` `.view-scroll` |
| 导航 | `.tabs` `.tab` `.segmented` `.seg` `.icon-btn` |
| 侧栏 | `.time-filter` `.time-seg` `.session-item` `.si-title` `.si-meta` `.si-bar` `.si-num` `.si-dot-err` |
| Metric | `.metric-strip` `.metric` `.metric-k/v/s` `.call-dist*` `.call-pill*` |
| Trace | `.timeline` `.tl-axis` `.tl-tick` `.tl-gap-label` `.tl-grid` `.tl-row.kind-*` `.tl-label` `.tl-text` `.tl-name` `.tl-sub` `.tl-meta` `.tl-bar.*` `.tl-legend` |
| 详情 | `.detail-kpis` `.dsec` `.kv` `.tok-table` `.block-head` `.detail-actions` |
| Context | `.ctx-chart` `.ctx-svg` `.ctx-bar-group` `.ctx-limit-line` `.ctx-compact-band` `.ctx-lower` `.stackbar` `.tbl` `.fixed-row` `.tool-bar-row` |
| Content | `.cm-toolbar` `.cm-treemap` `.cm-cell` `.cm-fixed` `.cm-side` `.cm-row` `.cm-bars` |
| 浮层 | `.tip` `.toast` `.skeleton` `.empty` `.placeholder` |

数据契约（`/api/session/:id` 新增字段）：`callStats{toolCalls,skillCalls,allCalls,byTool[{name,count}]}`（`toolCalls` 不含 Skill，`allCalls = toolCalls + skillCalls`，缺失工具名归 `unknown`；`stats` 与 `turns[]` 同步暴露 `skillCalls/allCalls/skillCount`）、`contextShape{shapeHash,systemChars,systemBlocks,tools[],toolsChars,toolsCount}`、`contentIndex[{spanId,category,subcategory,chars,ts,label}]`；LLM span 的 `detail` 增加 `maxTokens/betas/thinkingChars/textChars/toolUseChars`。
