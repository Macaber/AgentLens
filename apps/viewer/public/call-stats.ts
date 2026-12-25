// Shared, dependency-free call statistics helpers.
// Loaded by both the browser viewer (ES module) and the Node parsers, so the
// summary panel and the Trace filters/timeline always count the same spans.

import type {
  CallStats,
  CallStatsSessionLike,
  CallStatsSpan,
  SessionStats,
  SpanStats,
  ToolCallCount,
  ToolSpanLike,
  TurnCallCount,
} from './types.ts';

export const UNKNOWN_TOOL_NAME = 'unknown';

function rawToolName(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const v = value as { toolName?: unknown; name?: unknown };
  return v.toolName ?? v.name ?? '';
}

/** Normalize a tool name; missing/blank names collapse to "unknown" without dropping the call. */
export function normalizeToolName(value: unknown): string {
  const name = rawToolName(value);
  return typeof name === 'string' && name.trim() ? name.trim() : UNKNOWN_TOOL_NAME;
}

export function isToolSpan(span: unknown): span is ToolSpanLike {
  return !!span && typeof span === 'object' && (span as { kind?: unknown }).kind === 'tool';
}

/**
 * A Skill activation is an actual Skill tool span only.
 * Tool categories are assigned by each parser; fall back to the literal tool name
 * (case-insensitive) so a Skill span is still recognized if classification is missing.
 */
export function isSkillSpan(span: unknown): boolean {
  if (!isToolSpan(span)) return false;
  if (span.toolCategory === 'skill') return true;
  return normalizeToolName(span).toLowerCase() === 'skill';
}

/**
 * Compute mutually-exclusive call statistics from the unified span list.
 * - toolCalls: non-Skill tool spans (including subagent trees, each span once)
 * - skillCalls: Skill tool spans
 * - allCalls: toolCalls + skillCalls
 * - byTool: non-Skill tool spans grouped by real toolName (missing names => "unknown")
 */
export function computeCallStats(spans: readonly CallStatsSpan[] | null | undefined): CallStats {
  const list: readonly CallStatsSpan[] = Array.isArray(spans) ? spans : [];
  let toolCalls = 0;
  let skillCalls = 0;
  const counts = new Map<string, number>();
  for (const span of list) {
    if (!isToolSpan(span)) continue;
    if (isSkillSpan(span)) {
      skillCalls += 1;
      continue;
    }
    toolCalls += 1;
    const name = normalizeToolName(span);
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const byTool: ToolCallCount[] = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { toolCalls, skillCalls, allCalls: toolCalls + skillCalls, byTool };
}

/** Span-derived counts used to keep session.stats consistent with the unified spans. */
export function computeSpanStats(spans: readonly CallStatsSpan[] | null | undefined): SpanStats {
  const list: readonly CallStatsSpan[] = Array.isArray(spans) ? spans : [];
  const callStats = computeCallStats(list);
  let llmCalls = 0;
  let subagents = 0;
  let toolErrors = 0;
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'llm') llmCalls += 1;
    else if (s.kind === 'subagent') subagents += 1;
    else if (s.kind === 'tool' && s.isError) toolErrors += 1;
  }
  return { llmCalls, subagents, toolErrors, ...callStats };
}

/** Attach callStats and refresh session.stats from the final (post-subagent-merge) spans. */
export function applyCallStats(session: null | undefined): null | undefined;
export function applyCallStats<T extends CallStatsSessionLike>(session: T): T & { callStats: CallStats };
export function applyCallStats<T extends CallStatsSessionLike>(
  session: T | null | undefined
): (T & { callStats: CallStats }) | null | undefined {
  if (!session || typeof session !== 'object') return session as null | undefined;
  const spanStats = computeSpanStats(session.spans);
  const stats = { ...(session.stats || {}) } as SessionStats;
  stats.llmCalls = spanStats.llmCalls;
  stats.toolCalls = spanStats.toolCalls;
  stats.skillCalls = spanStats.skillCalls;
  stats.allCalls = spanStats.allCalls;
  stats.toolErrors = spanStats.toolErrors;
  if (Array.isArray(session.subagents)) stats.subagents = session.subagents.length;
  else if (stats.subagents == null) stats.subagents = spanStats.subagents;
  session.stats = stats;
  session.callStats = {
    toolCalls: spanStats.toolCalls,
    skillCalls: spanStats.skillCalls,
    allCalls: spanStats.allCalls,
    byTool: spanStats.byTool,
  };
  return session as T & { callStats: CallStats };
}

/** Recompute per-turn tool/skill counts from spans (including merged subagent spans). */
export function syncTurnCallCounts<T extends CallStatsSessionLike>(session: T): T {
  if (!session || !Array.isArray(session.turns) || !Array.isArray(session.spans)) return session;
  const turns: (TurnCallCount | null)[] = session.turns;
  for (const t of turns) {
    if (!t) continue;
    t.toolCount = 0;
    t.skillCount = 0;
  }
  for (const s of session.spans) {
    if (!s || s.kind !== 'tool' || s.turnIndex == null) continue;
    const t = turns[s.turnIndex];
    if (!t) continue;
    if (isSkillSpan(s)) t.skillCount = (t.skillCount ?? 0) + 1;
    else t.toolCount = (t.toolCount ?? 0) + 1;
  }
  return session;
}
