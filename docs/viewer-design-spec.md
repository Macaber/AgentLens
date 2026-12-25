# AgentLens Viewer 设计规格 v1

> 来源：Designer agent 设计评审（2026-12-25），已按此规格落地到 `apps/viewer/`。
> 适用范围：本地 viewer 三个视图（Trace / Context / Content），以及**后续正式产品页面**（OpenCode 双端对比、A/B 报告、回归门禁）复用的视觉语言。

## A. 设计方向

**像实验室仪器面板，而不是仪表盘皮肤**：默认冷白浅色主题、发丝描边、颜色只用来编码数据，所有数字等宽对齐，一眼看出「哪里贵、哪里慢、哪里错」。原深色冷灰主题完整保留，可通过 appbar 按钮切换。

原则：

1. **颜色即数据，不做装饰**。结构、层级、分隔全部用灰阶 + 1px 发丝线；同一工具类别在 Trace / Context / Content 三处必须同色（Bash 永远橙，浅色主题使用加深后的橙色保证白底可读）。
2. **三层表面，不叠阴影**：`bg-0`（底）→ `bg-1`（侧栏）→ `bg-2`（面板）→ `bg-3`（悬停）→ `bg-4`（选中）→ `bg-inset`（代码块）。阴影只允许在浮层（tooltip、<1440px 抽屉）。
3. **精确与估算必须一眼可分**：token 来自 usage 是精确值；内容体量按 `字符数 ÷ 4` 估算，一律加 `≈` + 斜纹纹理（`--hatch-est`）。
4. **一处选中，处处联动**：`state.selectedId` 是唯一真相，Trace 行 / Context 柱 / Content 块 / 详情抽屉共享同一个 spanId；深链 `#/s/<id>?view=context&span=<spanId>`。
5. **密度优先，但数字要能扫**：行高 24px、字号下限 11px、数字 `tabular-nums` + 右对齐 + 单位弱化。
6. **不隐藏信息，只分层**：摘要 → 展开 → 原始 JSON；截断的文本标出字符数并可展开。
7. **主题即 token，浅色为默认**：浅色 token 定义在 `:root`，原暗色 token 原值保留在 `:root[data-theme="dark"]`；组件、内联 SVG 与 treemap 只消费 CSS 变量（或 `color-mix()`），不写死颜色。浅色正文 / 弱化文字在面板与着色 treemap 块上满足 WCAG 对比度（≥4.5:1），类别色在白底可读。

复用槽位（后续页面用）：`--c-agent-claude`、`--c-agent-opencode`、`--c-variant-a/b`、`--c-pass`、`--c-fail`、`--c-delta-up/down`、`--c-gate-block`。

## B. Design tokens

默认浅色定义在 `:root`；暗色为 `:root[data-theme="dark"]` 的显式覆盖（保留改造前的精确 token 与硬编码颜色）。主题选择由 `public/theme.ts` 管理并写入 `<html data-theme>`；除两个 token 块外，`styles.css` 组件规则与 `app.ts` 内联样式不写死颜色。

### 表面 / 边框

| Token | Light（默认） | Dark | 用途 |
|---|---|---|---|
| `--bg-0` | `#f5f7fb` | `#0a0c11` | 应用底 |
| `--bg-1` | `#ffffff` | `#0f1218` | 侧栏、appbar |
| `--bg-2` | `#ffffff` | `#141821` | 面板、时间线底 |
| `--bg-3` | `#eef2f8` | `#1a1f2b` | hover、输入框 |
| `--bg-4` | `#e3eaf5` | `#212736` | 选中行 |
| `--bg-inset` | `#f1f4f9` | `#080a0e` | `pre` 代码块 |
| `--border-hairline` | `#e2e8f1` | `#1e2331` | 行分隔、缩进参考线 |
| `--border` | `#cbd5e3` | `#262c3c` | 面板边框 |
| `--border-strong` | `#aab6c9` | `#343c52` | hover 边框、浮层 |
| `--border-focus` | `#3f4bd0` | `#5b6cff` | 焦点环 |

### 文字

| Token | Light（默认） | Dark | 用途 |
|---|---|---|---|
| `--text-hi` | `#111827` | `#eef1f8` | 标题 / 主数值 |
| `--text` | `#263042` | `#d3d9e6` | 正文 |
| `--text-muted` | `#404b5d` | `#8b93a7` | 次要 |
| `--text-dim` | `#505c6f` | `#6e778c` | 刻度 / 元信息 |
| `--text-faint` | `#5f6b7e` | `#4d5568` | 装饰 |

### 强调

| Token | Light（默认） | Dark |
|---|---|---|
| `--accent` | `#4351c9` | `#6d7cff` |
| `--accent-hover` | `#3442b8` | `#8693ff` |
| `--accent-press` | `#2b37a3` | `#5a68e8` |
| `--accent-soft` | `rgba(67, 81, 201, .10)` | `rgba(109, 124, 255, .14)` |
| `--accent-line` | `rgba(67, 81, 201, .45)` | `rgba(109, 124, 255, .45)` |
| `--accent-text` | `#2f3cab` | `#c2c9ff` |

### 类别色

| Token | Light（默认） | Dark | 对应 |
|---|---|---|---|
| `--c-turn` | `#475569` | `#5b6478` | Turn |
| `--c-llm` | `#4351c9` | `#7c8cff` | LLM 调用 |
| `--c-thinking` | `#6d28d9` | `#a78bfa` | 思考 |
| `--c-shell` | `#9a4a06` | `#f5a742` | Bash |
| `--c-read` | `#0f766e` | `#2dd4bf` | 读文件 |
| `--c-edit` | `#166534` | `#4ade80` | 改文件 |
| `--c-search` | `#0369a1` | `#38bdf8` | 搜索 |
| `--c-web` | `#1d4ed8` | `#60a5fa` | 联网 |
| `--c-agent` | `#be185d` | `#f472b6` | 子代理 |
| `--c-skill` | `#7c3aed` | `#c084fc` | Skill |
| `--c-mcp` | `#a21caf` | `#e879f9` | MCP |
| `--c-other` | `#5b687c` | `#94a3b8` | 其他工具 |

### 语义色 / Token 构成色

| Token | Light（默认） | Dark | 用途 |
|---|---|---|---|
| `--c-error` | `#dc2626` | `#ef4444` | 错误主色 |
| `--c-error-text` | `#b91c1c` | `#fca5a5` | 错误文字 |
| `--c-error-bg` | `rgba(220, 38, 38, .08)` | `rgba(239, 68, 68, .10)` | 错误底 |
| `--c-warn` | `#92400e` | `#f59e0b` | 警告 |
| `--c-ok` | `#166534` | `#34d399` | 成功 / 通过 |
| `--c-ok-text` | `#166534` | `#86efac` | 成功文字 |
| `--c-compact` | `#c2410c` | `#fb923c` | 压缩事件 |
| `--c-idle` | `rgba(15, 23, 42, .05)` | `rgba(255, 255, 255, .045)` | 空闲底 |
| `--hatch-est` | 45° 深色斜纹 `rgba(15, 23, 42, .12)` | 45° 浅色斜纹 `rgba(255, 255, 255, .16)` | 估算纹理 |
| `--tok-input` | `#4338ca` | `#6366f1` | input token |
| `--tok-cache-read` | `#0e7490` | `#22d3ee` | cache read |
| `--tok-cache-write` | `#6d28d9` | `#a78bfa` | cache write |
| `--tok-output` | `#166534` | `#34d399` | output token |
| `--ctx-limit` | `#dc2626` | `#ef4444` | Context 上限线 |
| `--ctx-warn` | `#92400e` | `#f59e0b` | Context 警告 |

内容类别：`--c-user` `#475569` / `#e2e8f0` · `--c-text` `#4351c9` / `#7c8cff` · `--c-tooluse` `#0e7490` / `#22d3ee` · `--c-system` `#5b687c` / `#7d879c` · `--c-tools` `#475569` / `#4f5768` · `--c-attach` `#6b7280` / `#a3a3a3`（前者 Light，后者 Dark）。

### 组件专用 token（主题切换时随变量联动）

| Token | Light（默认） | Dark | 用途 |
|---|---|---|---|
| `--scroll-thumb` / `--scroll-thumb-hover` | `#c2cad8` / `#9faabc` | `#252b3a` / `#333b4f` | 滚动条滑块 |
| `--code-text` / `--code-prompt-text` | `#1f2937` / `#111827` | `#d6dbeb` / `#e8ecff` | `pre` 输出与 prompt 文本 |
| `--grid-line` / `--table-row-border` | `rgba(15,23,42,.07)` / `rgba(15,23,42,.06)` | `rgba(255,255,255,.05)` / `rgba(255,255,255,.03)` | SVG 网格线 / 表格行线 |
| `--tl-turn-border` | `rgba(71,85,105,.45)` | `rgba(91,100,120,.55)` | 时间线 Turn 竖线 |
| `--subagent-bg` | `rgba(190,24,93,.10)` | `rgba(244,114,182,.14)` | 子代理区间底 |
| `--row-selected-ring` | `rgba(15,23,42,.22)` | `rgba(255,255,255,.28)` | 选中行内环 |
| `--compact-band-bg` | `rgba(194,65,12,.09)` | `rgba(251,146,60,.10)` | 压缩事件竖带 |
| `--llm-bar-from` / `--llm-bar-to` | `#5b68e8` / `#4351c9` | `#8b98ff` / `#6d7cff` | LLM 时间条渐变 |
| `--llm-bar-highlight` | `rgba(255,255,255,.22)` | `rgba(255,255,255,.18)` | LLM 条高光 |
| `--stackbar-text` | `#ffffff` | `rgba(0,0,0,.72)` | 堆叠条段内文字 |
| `--c-error-border-soft` / `--c-error-border` | `rgba(185,28,28,.45)` / `.6` | `rgba(239,68,68,.45)` / `.6` | 错误芯片 / pre 边框 |
| `--c-ok-line` | `rgba(21,128,61,.45)` | `rgba(52,211,153,.5)` | 成功芯片边框 |
| `--bar-hover-filter` / `--ctx-hover-filter` / `--cm-hover-filter` | `brightness(.92)` / `.92` / `1.04` | `brightness(1.15)` / `1.22` / `1.25` | 柱 / 地图块 hover |
| `--shadow-1` | `0 1px 2px rgba(15,23,42,.08)` | `0 1px 2px rgba(0,0,0,.40)` | 按钮 / 选中 tab |
| `--shadow-2` | `0 8px 24px rgba(15,23,42,.14)` | `0 8px 24px rgba(0,0,0,.45)` | 抽屉 |
| `--shadow-pop` | `0 12px 32px rgba(15,23,42,.18)` + 1px `--border-strong` | `0 12px 32px rgba(0,0,0,.55)` + 1px `--border-strong` | tooltip / 浮层 |

### 主题选择、持久化与对比度

- 默认主题 **light**：`<html lang="zh-CN" data-theme="light">`；`<head>` 内联脚本在样式表之前读取 `localStorage['agentlens.theme']`，仅当值为 `dark` 时设 `data-theme="dark"`，否则保持 `light`，避免刷新闪烁。
- appbar 右侧 `#theme-toggle` 按钮显示目标主题（浅色下为 `☾ 暗色`，暗色下为 `☀ 浅色`），带 `title` / `aria-label` 与 `:focus-visible` 焦点环；点击后 `public/theme.ts` 校验并写入 `agentlens.theme`，同时更新 `<html data-theme>`。
- 非法值、缺失或 `localStorage` 不可用（隐私模式、配额、禁用）时 `readStoredTheme` 回退 `light`；`writeStoredTheme` 吞掉写入异常，但当前页面切换仍生效。
- `color-scheme` 随主题声明为 `light` / `dark`，让原生滚动条与表单控件匹配。
- 浅色对比度：`--text-hi #111827` / `--text #263042` / `--text-muted #404b5d` / `--text-dim #505c6f` 在白底约 17.7 / 13.3 / 8.8 / 6.8:1，在 18% 着色 treemap 块上弱化文字仍 ≥4.5:1；类别与 token 色在白底上均 ≥4.5:1（最低约 4.8:1），`--c-error #dc2626` 与 `--c-attach #6b7280` 在 `--bg-3` 上约 4.3:1，只用于图标 / 数据条而不用于正文；堆叠条白字在各类别底色上 ≥4.8:1。暗色不改变原配色与原有对比关系。
- Treemap 色块背景 / 边框与来源 chip 使用 `color-mix(in srgb, var(--c-*) N%, transparent)`，跟随当前主题的类别变量自动适配，不依赖 JS 重新渲染。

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

- **Appbar**：`☰` 折叠侧栏 · 会话标题 + sessionId 短码 · 分段 tabs（Trace / Context / Content）· 主题切换按钮（`☾ 暗色` / `☀ 浅色`，`#theme-toggle`，显示目标主题）· 复制深链 · 下载 bundle。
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
- Treemap：squarified（约 50 行 JS），一级块 = 内容类别，`工具输出` 内部再切二级（Bash / 读文件 / …）；块背景 `color-mix(in srgb, var(--c-*) 18%, transparent)`、边框 `color-mix(in srgb, var(--c-*) 45%, transparent)`（二级块 20% / 45%），随浅色 / 暗色主题自动适配；面积足够才显示标签。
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
| Shell | `.appbar` `.crumb` `.meta-strip` `.view` `.view-sub` `.view-scroll` `.theme-toggle` `.theme-toggle-ico` `.theme-toggle-label` |
| 导航 | `.tabs` `.tab` `.segmented` `.seg` `.icon-btn` |
| 侧栏 | `.time-filter` `.time-seg` `.session-item` `.si-title` `.si-meta` `.si-bar` `.si-num` `.si-dot-err` |
| Metric | `.metric-strip` `.metric` `.metric-k/v/s` `.call-dist*` `.call-pill*` |
| Trace | `.timeline` `.tl-axis` `.tl-tick` `.tl-gap-label` `.tl-grid` `.tl-row.kind-*` `.tl-label` `.tl-text` `.tl-name` `.tl-sub` `.tl-meta` `.tl-bar.*` `.tl-legend` |
| 详情 | `.detail-kpis` `.dsec` `.kv` `.tok-table` `.block-head` `.detail-actions` |
| Context | `.ctx-chart` `.ctx-svg` `.ctx-bar-group` `.ctx-limit-line` `.ctx-compact-band` `.ctx-lower` `.stackbar` `.tbl` `.fixed-row` `.tool-bar-row` |
| Content | `.cm-toolbar` `.cm-treemap` `.cm-cell` `.cm-fixed` `.cm-side` `.cm-row` `.cm-bars` |
| 浮层 | `.tip` `.toast` `.skeleton` `.empty` `.placeholder` |

数据契约（`/api/session/:id` 新增字段）：`callStats{toolCalls,skillCalls,allCalls,byTool[{name,count}]}`（`toolCalls` 不含 Skill，`allCalls = toolCalls + skillCalls`，缺失工具名归 `unknown`；`stats` 与 `turns[]` 同步暴露 `skillCalls/allCalls/skillCount`）、`contextShape{shapeHash,systemChars,systemBlocks,tools[],toolsChars,toolsCount}`、`contentIndex[{spanId,category,subcategory,chars,ts,label}]`；LLM span 的 `detail` 增加 `maxTokens/betas/thinkingChars/textChars/toolUseChars`。
