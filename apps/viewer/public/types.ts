// Shared type contracts for the AgentLens local viewer.
//
// This module is type-only: Node adapters import it with `import type` for the
// unified span/session model, the HTTP API response shapes, and the Trace
// Bundle export; the browser app uses the same declarations for its state.
// Runtime code (call-stats.ts) is the only JS value module shared by both sides.

export type SourceId = 'claude' | 'dsh' | 'antigravity' | 'bocomcode';
export type ViewName = 'trace' | 'context' | 'content';
export type FilterKey = 'all' | 'llm' | 'tool' | 'skill' | 'bash' | 'subagent' | 'compact' | 'error';
export type SortDir = 'asc' | 'desc';
export type TimeRangePreset = 'all' | 'today' | '7d' | '30d';
export type ThemeMode = 'light' | 'dark';
export type Density = 'compact' | 'comfy';
export type SpanKind = 'turn' | 'llm' | 'tool' | 'subagent' | 'compact';
export type ToolCategory =
  | 'shell'
  | 'file_read'
  | 'file_edit'
  | 'search'
  | 'web'
  | 'agent'
  | 'skill'
  | 'mcp'
  | 'other';
export type TurnKind = 'user' | 'background' | 'command' | 'system' | 'empty';
export type ContentCategory = 'user' | 'thinking' | 'text' | 'tool_use' | 'tool_result' | 'attachment';
export type CostSource = 'unknown' | 'recomputed' | 'agent_reported';

// ---------------------------------------------------------------- tokens / cost

export interface Tokens {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
}

export interface CostModel {
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
}

export interface Cost {
  cost_usd: number | null;
  cost_source: CostSource;
  totalAPIDuration?: number | null;
  totalToolDuration?: number | null;
  models: CostModel[];
}

// ---------------------------------------------------------------- call statistics

export interface ToolCallCount {
  name: string;
  count: number;
}

export interface CallStats {
  toolCalls: number;
  skillCalls: number;
  allCalls: number;
  byTool: ToolCallCount[];
}

export interface SpanStats extends CallStats {
  llmCalls: number;
  subagents: number;
  toolErrors: number;
}

/**
 * Minimal shape consumed by the call-stat helpers. `kind`, `toolName`,
 * `toolCategory` and `isError` are `unknown` so the helpers stay defensive
 * against partially-formed adapter spans and non-array inputs.
 */
export interface CallStatsSpan {
  id?: unknown;
  parentId?: unknown;
  kind?: unknown;
  toolName?: unknown;
  name?: unknown;
  toolCategory?: unknown;
  isError?: unknown;
  turnIndex?: number | null;
}

export interface ToolSpanLike extends CallStatsSpan {
  kind: 'tool';
}

export interface TurnCallCount {
  index?: number;
  toolCount?: number;
  skillCount?: number;
}

export interface CallStatsSessionLike {
  spans?: readonly CallStatsSpan[] | null;
  stats?: SessionStats | Partial<SessionStats> | null;
  subagents?: readonly unknown[] | null;
  turns?: (TurnCallCount | null)[] | null;
  callStats?: CallStats;
}

// ---------------------------------------------------------------- session model

export interface SessionStats {
  turns: number;
  llmCalls: number;
  toolCalls: number;
  skillCalls: number;
  allCalls: number;
  subagents: number;
  errors: number;
  toolErrors: number;
  llmRetries?: number;
}

export interface Turn {
  id: string;
  index: number;
  promptId: string | null;
  kind: TurnKind;
  prompt: string;
  promptLength: number;
  startTs: number;
  endTs: number;
  durationMs: number;
  llmCount: number;
  toolCount: number;
  skillCount: number;
  tokens: Tokens;
  errors: number;
}

export interface InputTailBlock {
  type: string;
  chars: number;
  preview?: string;
  name?: string;
  isError?: boolean;
}

export interface InputTailMessage {
  role: string;
  chars: number;
  blocks: InputTailBlock[];
}

export interface InputTail {
  total: number;
  missing: number;
  messages: InputTailMessage[];
}

export type PermissionDecision =
  | string
  | {
      decision?: string;
      source?: string;
      reasonType?: string;
      [key: string]: unknown;
    };

/**
 * Superset of the per-kind span detail payloads produced by the adapters.
 * Unknown adapter-specific keys (e.g. compaction metadata) stay available
 * through the index signature instead of `any`.
 */
export interface SpanDetail {
  [key: string]: unknown;
  // LLM
  model?: string | null;
  requestId?: string | null;
  querySource?: string | null;
  stopReason?: string | null;
  effort?: string | null;
  durationMs?: number;
  tokens?: Tokens;
  promptSize?: number;
  thinkingMs?: number;
  thinking?: string | null;
  texts?: string | null;
  toolUses?: number;
  toolUseIds?: string[];
  inputTail?: InputTail | null;
  maxTokens?: number | null;
  betas?: string[];
  thinkingChars?: number;
  textChars?: number;
  toolUseChars?: number;
  subagent?: string;
  // Tool
  toolName?: string;
  category?: ToolCategory;
  toolUseId?: string;
  pending?: boolean;
  input?: string;
  inputFull?: string;
  output?: string;
  stderr?: string;
  isError?: boolean;
  permissionDecision?: PermissionDecision | null;
  inputChars?: number;
  outputChars?: number;
  jobKind?: string | null;
  jobStatus?: string | null;
  // Subagent
  agentId?: string;
  agentType?: string | null;
  description?: string | null;
  spawnDepth?: number | null;
  requestShape?: unknown;
  llmCalls?: number;
  toolCalls?: number;
  finished?: boolean;
  transcript?: string;
  // Turn / compaction
  prompt?: string;
  promptLength?: number;
  promptId?: string | null;
  kind?: string;
  preTokens?: number;
  postTokens?: number;
}

export interface Span {
  id: string;
  parentId: string | null;
  kind: SpanKind;
  name: string;
  label: string;
  startTs: number;
  endTs: number;
  durationMs: number;
  depth: number;
  turnIndex: number | null;
  tokens?: Tokens;
  isError?: boolean;
  toolName?: string;
  toolCategory?: ToolCategory;
  detail?: SpanDetail;
  /** Present on Claude Code turn spans; kept for API compatibility. */
  turnRef?: Turn;
}

export interface SessionError {
  errorId: string;
  type: string;
  spanId: string | null;
  turnIndex: number | null;
  ts: number | null;
  toolUseId?: string;
  toolName?: string;
  message: string;
}

export interface SubagentInfo {
  agentId: string;
  name: string;
  agentType?: string | null;
  description?: string | null;
  model?: string | null;
  spanId: string;
  parentSpanId: string | null;
  llmCalls: number;
  toolCalls: number;
  tokens: Tokens;
  durationMs: number;
  startTs: number;
  endTs: number;
}

export interface SystemBlockSummary {
  chars: number;
  preview: string;
}

export interface ToolDefinitionSummary {
  name: string;
  chars: number;
  descChars: number;
}

export interface ContextShape {
  shapeHash: string | null;
  systemChars: number;
  systemBlocks: SystemBlockSummary[];
  tools: ToolDefinitionSummary[];
  toolsChars: number;
  toolsCount: number;
}

export interface ContentItem {
  spanId: string | null;
  category: ContentCategory;
  subcategory: string | null;
  chars: number;
  ts: number | null;
  label: string;
  agentId?: string;
  agentName?: string;
}

export interface Session {
  sessionId: string;
  title: string;
  project: string | null;
  cwd: string | null;
  version: string | null;
  gitBranch: string | null;
  models: string[];
  startedAt: string | null;
  endedAt: string | null;
  startTs: number;
  endTs: number;
  durationMs: number;
  tokens: Tokens;
  cost: Cost;
  stats: SessionStats;
  turns: Turn[];
  spans: Span[];
  errors: SessionError[];
  subagents: SubagentInfo[];
  contextShape: ContextShape | null;
  contentIndex: ContentItem[];
  callStats: CallStats;
  source?: SourceId;
}

/** Session literal before `applyCallStats` attaches the derived `callStats`. */
export type SessionDraft = Omit<Session, 'callStats'> & { callStats?: CallStats };

// ---------------------------------------------------------------- API responses

export interface HealthResponse {
  ok: boolean;
  projects: string;
}

export interface SessionSummary {
  sessionId: string;
  title: string;
  project: string | null;
  cwd: string | null;
  version: string | null;
  gitBranch: string | null;
  models: string[];
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number;
  tokens: Tokens;
  cost: Cost;
  stats: SessionStats;
  callStats: CallStats;
}

export interface SessionListItem {
  sessionId: string;
  title: string;
  project?: string | null;
  cwd?: string | null;
  version?: string | null;
  gitBranch?: string | null;
  models?: string[];
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number;
  tokens?: Tokens;
  cost?: Cost;
  stats?: SessionStats;
  callStats?: CallStats;
  source?: SourceId;
  mtimeMs: number;
  size?: number;
  error?: string;
}

export interface SessionsResponse {
  sessions: SessionListItem[];
}

export interface ApiErrorResponse {
  error: string;
}

// ---------------------------------------------------------------- Trace Bundle (schemas/trace.schema.json)

export type BundleAgent = 'claude_code' | 'opencode' | 'other';
export type BundleTraceStatus = 'ok' | 'error' | 'timeout' | 'cancelled';
export type BundleSpanStatus = 'ok' | 'error' | 'cancelled';

export interface BundleCost {
  cost_usd: number;
  cost_source: CostSource;
  pricing_table_version: string | null;
}

export interface TraceBundleSession {
  session_id: string;
  agent: BundleAgent;
  agent_version: string | null;
  trace_group_id: string | null;
  parent_session_id: string | null;
  started_at: string;
  ended_at: string | null;
  turn_count: number;
}

export interface TraceBundleTrace {
  trace_id: string;
  trace_group_id: string;
  agent: BundleAgent;
  agent_version: string | null;
  adapter_version: string | null;
  model: string;
  session_id: string | null;
  task_id: string | null;
  dataset_item_id: string | null;
  experiment_id: string | null;
  variant: string | null;
  repo_url: string | null;
  git_sha: string | null;
  env_fingerprint: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number;
  status: BundleTraceStatus;
  stop_reason: string | null;
  turns_count: number;
  llm_calls_count: number;
  tool_calls_count: number;
  skill_calls_count: number;
  all_calls_count: number;
  errors_count: number;
  tokens: Tokens;
  cost: BundleCost;
  root_span_ids: string[];
  ingested_at: string | null;
}

export interface TraceBundleTurn {
  trace_id: string;
  turn_index: number;
  prompt_id: string | null;
  otel_trace_id: string | null;
  root_span_id: string;
  user_prompt_digest: string | null;
  user_prompt_ref: string;
  user_prompt_length: number;
  started_at: string;
  duration_ms: number;
  llm_calls_count: number;
  tool_calls_count: number;
  skill_calls_count: number;
  all_calls_count: number;
  tokens: Tokens;
  cost: BundleCost;
  status: BundleSpanStatus;
  error_ref: string | null;
  compaction: boolean;
}

export interface TraceBundleSpan {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  turn_index: number;
  seq: number;
  name: string;
  duration_ms: number;
  status: BundleSpanStatus;
  raw_ref: string | null;
  extra: Record<string, unknown>;
  kind: 'llm_call' | 'tool_call' | 'retrieval';
  // llm_call
  model?: string;
  provider?: string | null;
  query_source?: string | null;
  tokens?: Tokens;
  cost?: BundleCost;
  retry_count?: number;
  stop_reason?: string | null;
  error_class?: string | null;
  // tool_call / retrieval
  tool_name?: string;
  tool_name_safe?: string;
  tool_use_id?: string;
  category?: ToolCategory;
  args_digest?: string | null;
  args_ref?: string | null;
  success?: boolean;
  error_ref?: string | null;
  query_digest?: string | null;
  query_ref?: string | null;
  result_count?: number | null;
  result_bytes?: number | null;
  cache_hit?: boolean | null;
  output_digest?: string | null;
  output_ref?: string | null;
  output_bytes?: number | null;
  bash_command_class?: string | null;
  bash_argv0?: string | null;
}

export interface TraceBundleError {
  error_id: string;
  trace_id: string;
  span_id: string;
  turn_index: number | null;
  type: string;
  error_class: string | null;
  message_digest: string | null;
  message_ref: string | null;
  recoverable: boolean;
  related_tool_use_id: string | null;
  related_request_id: string | null;
  occurred_at: string | null;
}

export interface TraceBundle {
  schema_version: string;
  exported_at: string;
  session: TraceBundleSession;
  trace: TraceBundleTrace;
  turns: TraceBundleTurn[];
  spans: TraceBundleSpan[];
  errors: TraceBundleError[];
}

// ---------------------------------------------------------------- browser state

export interface ViewRange {
  start: number;
  end: number;
}

export interface CompressionSeg {
  start: number;
  end: number;
  prefix: number;
  dur: number;
}

export interface CompressionGap {
  start: number;
  end: number;
  ms: number;
  at: number;
}

export interface CompressionState {
  segs: CompressionSeg[];
  gaps: CompressionGap[];
  total: number;
}

export interface ContextSeriesItem {
  spanId: string;
  index: number;
  ts: number;
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  prompt: number;
  output: number;
  reasoning: number;
  durationMs: number;
  stopReason?: string | null;
  betas: string[];
}

export interface ContextState {
  series: ContextSeriesItem[];
  limit: number;
  selected: string | null;
  compacts: Span[];
}

export interface ContentLeaf {
  key: string;
  label: string;
  color: string;
  chars: number;
}

export interface ContentChild extends ContentLeaf {
  tokens: number;
}

export interface ContentCategoryNode extends ContentLeaf {
  tokens: number;
  pct: number;
  children: ContentChild[];
  items: ContentItem[];
}

export interface ContentData {
  total: number;
  tokens: number;
  categories: ContentCategoryNode[];
  itemCount: number;
}

export interface ContentState {
  mode: 'treemap' | 'bars';
  category: string | null;
  selected?: string | null;
  data: ContentData | null;
}

export interface ViewerState {
  sessions: SessionListItem[];
  session: Session | null;
  view: ViewName | null;
  viewRange: ViewRange;
  zoom: number;
  collapse: boolean;
  density: Density;
  filter: FilterKey;
  search: string;
  sourceFilter: string;
  timeRange: TimeRangePreset;
  theme: ThemeMode;
  sortDir: SortDir;
  collapsedProjects: Set<string>;
  selectedId: string | null;
  spanById: Map<string, Span>;
  subagentDescendants: Set<string>;
  compression: CompressionState;
  ctx: ContextState;
  cm: ContentState;
  dirty: { context: boolean; content: boolean };
  _tipEl?: object | null;
}
