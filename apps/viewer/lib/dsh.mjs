// DeepSeek Harness (dsh) local session reader.
// Reads ~/.dsh/sessions/<project>/<sessionId>/session.v4.jsonl.zstd and maps it into
// the same normalized session model that transcript.mjs produces for Claude Code.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { normalizeToolName, applyCallStats, syncTurnCallCounts } from '../public/call-stats.js';

const truncate = (s, n = 4000) => {
  if (typeof s !== 'string') return '';
  return s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars]` : s;
};

const zeroTokens = () => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 });
function addTokens(a, b) {
  if (!b) return a;
  a.input += b.input || 0;
  a.output += b.output || 0;
  a.cache_read += b.cache_read || 0;
  a.cache_write += b.cache_write || 0;
  a.reasoning += b.reasoning || 0;
  return a;
}
function sumTokens(list) {
  const t = zeroTokens();
  for (const x of list) if (x) addTokens(t, x);
  return t;
}

function usageTokens(u) {
  if (!u) return zeroTokens();
  return {
    input: u.inputTokens ?? 0,
    output: u.outputTokens ?? 0,
    cache_read: u.cacheReadTokens ?? 0,
    cache_write: u.cacheWriteTokens ?? 0,
    reasoning: u.reasoningTokens ?? 0,
  };
}

/** Join the text blocks of a dsh message content (string | block[]). */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'string') return b;
      if (b && b.type === 'text') return b.text || '';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function classifyTool(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'bash' || n === 'bash_output' || n === 'job_output' || n === 'job_kill') return 'shell';
  if (n === 'read' || n === 'read_image') return 'file_read';
  if (n === 'write' || n === 'edit' || n === 'multi_edit') return 'file_edit';
  if (n === 'grep' || n === 'glob' || n === 'ls') return 'search';
  if (n === 'web_fetch' || n === 'web_search') return 'web';
  if (n === 'skill') return 'skill';
  if (n.startsWith('mcp__')) return 'mcp';
  if (n === 'agent' || n === 'task' || n === 'spawn_agent' || n === 'send_message') return 'agent';
  return 'other';
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : { value: v };
  } catch {
    return raw ? { raw: String(raw) } : {};
  }
}

function summarizeToolInput(name, input) {
  const n = String(name || '').toLowerCase();
  if (n === 'bash') return input.command ? truncate(String(input.command), 300) : '';
  if (n === 'read' || n === 'edit' || n === 'write' || n === 'read_image') return input.file_path ? String(input.file_path) : '';
  if (n === 'grep' || n === 'glob') return [input.pattern, input.path].filter(Boolean).join('  ·  ');
  if (n === 'web_fetch' || n === 'web_search') return String(input.url || input.query || '');
  if (n === 'skill') return String(input.skill || input.name || '');
  if (n === 'send_message') return String(input.to || input.recipient || '');
  const first = Object.entries(input || {})
    .slice(0, 2)
    .map(([k, v]) => `${k}=${truncate(typeof v === 'string' ? v : JSON.stringify(v), 80)}`);
  return first.join(' ');
}

function readEntries(file) {
  const raw = fs.readFileSync(file);
  let text;
  if (file.endsWith('.zstd')) {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('当前 Node 不支持 zstd 解压（需要 Node ≥ 22.15 / 23.8）');
    }
    text = zlib.zstdDecompressSync(raw).toString('utf8');
  } else {
    text = raw.toString('utf8');
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

/** Cheap meta read: only the first `session` entry (file is fully decompressed anyway). */
export function readDshMeta(file) {
  const entries = readEntries(file);
  const s = entries.find((e) => e.type === 'session') || {};
  return {
    sessionId: s.id || path.basename(path.dirname(file)),
    createdAt: s.createdAt ?? null,
    cwd: s.cwd ?? null,
    parentSession: s.parentSession ?? null,
    origin: s.origin ?? null,
    delegationDepth: s.delegationDepth ?? 0,
    agentPreset: s.agentPreset ?? null,
    version: s.version ?? null,
    entryCount: entries.length,
    firstTs: entries.length ? entries.find((e) => typeof e.time === 'number')?.time ?? null : null,
  };
}

/** List session.v4.jsonl(.zstd) files under ~/.dsh/sessions. */
export function listDshSessionFiles(sessionsDir) {
  const out = [];
  let projects = [];
  try {
    projects = fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const p of projects) {
    const projDir = path.join(sessionsDir, p.name);
    let dirs = [];
    try {
      dirs = fs.readdirSync(projDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const d of dirs) {
      const file = path.join(projDir, d.name, 'session.v4.jsonl.zstd');
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      out.push({ sessionId: d.name, file, projectDir: projDir, project: p.name, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return out;
}

function findFinishReason(ams) {
  for (const a of ams) {
    const stream = a.stream || [];
    for (const item of stream) {
      const ch = item && item.chunk;
      if (ch && ch.type === 'finish' && ch.reason && ch.reason.kind) return ch.reason.kind;
    }
  }
  return null;
}

/** Build the normalized AgentLens session for one dsh transcript file (main only, no children). */
function buildSession(entries, file) {
  const metaEntry = entries.find((e) => e.type === 'session') || {};
  const sessionId = metaEntry.id || path.basename(path.dirname(file));
  const cwd = metaEntry.cwd || null;

  const turnStart = new Map();
  const turnEnd = new Map();
  const stepStart = new Map();
  const stepEnd = new Map();
  const assistantByStep = new Map(); // key -> [{ts, ...data}]
  const toolCalls = [];
  const toolResults = new Map();
  const jobs = new Map();
  const userMsgs = [];
  const sysMsgs = [];
  const headers = [];
  const modelTimeline = [];
  const compactions = [];
  const retries = [];
  const titles = [];
  const teamMembers = new Map(); // member id -> {name, description}
  let descriptor = null;
  let firstTs = Infinity;
  let lastTs = -Infinity;

  for (const e of entries) {
    const ts = typeof e.time === 'number' ? e.time : null;
    if (ts != null) {
      if (ts < firstTs) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
    }
    const d = e.data || {};
    switch (e.type) {
      case 'turn/start':
        turnStart.set(d.turn, ts);
        break;
      case 'turn/end':
        turnEnd.set(d.turn, { ts, reason: d.reason || null });
        break;
      case 'step/start':
        stepStart.set(`${d.turn}:${d.step}`, ts);
        break;
      case 'step/end':
        stepEnd.set(`${d.turn}:${d.step}`, ts);
        break;
      case 'assistant/message': {
        const key = `${d.turn}:${d.step}`;
        if (!assistantByStep.has(key)) assistantByStep.set(key, []);
        assistantByStep.get(key).push({ ts, ...d });
        break;
      }
      case 'tool/call':
        toolCalls.push({ turn: d.turn, step: d.step, callId: d.callId, name: d.name, argsRaw: d.arguments, ts });
        break;
      case 'tool/result': {
        const m = d.message || {};
        toolResults.set(m.toolCallId || d.callId, { ts, content: m.content, isError: !!m.isError });
        break;
      }
      case 'job/registered': {
        const cid = d.toolCall?.callId;
        if (cid) jobs.set(cid, { ...(jobs.get(cid) || {}), startedAt: d.startedAt ?? ts, kind: d.kind, label: d.label });
        break;
      }
      case 'job/settled': {
        const cid = d.toolCall?.callId;
        if (cid) jobs.set(cid, { ...(jobs.get(cid) || {}), finishedAt: d.finishedAt ?? ts, status: d.status, detail: d.detail });
        break;
      }
      case 'user/message': {
        const kind = d.source?.kind || 'user';
        const text = textOf(d.content);
        userMsgs.push({ ts, kind, text, chars: text.length });
        break;
      }
      case 'system/message':
        sysMsgs.push({ ts, content: d.message?.content || [] });
        break;
      case 'request/header':
        headers.push({ ts, header: d.header || {} });
        break;
      case 'request/context':
        modelTimeline.push({ ts, provider: d.provider, model: d.model, contextWindow: d.contextWindow });
        break;
      case 'model/selection':
        modelTimeline.push({ ts, provider: d.provider, model: d.model });
        break;
      case 'compaction/start':
        compactions.push({ id: d.compactionId, turn: d.turn, startTs: ts, endTs: null, summaryChars: 0, preTokens: 0 });
        break;
      case 'compaction/end': {
        const c = compactions.find((x) => x.id === d.compactionId);
        if (c) c.endTs = ts;
        break;
      }
      case 'compaction/summary': {
        const c = compactions.find((x) => x.id === d.compactionId);
        if (c) c.summaryChars = textOf(d.summary).length;
        break;
      }
      case 'compaction/prune': {
        const c = compactions[compactions.length - 1];
        if (c) c.preTokens += d.shadowedTokenCount || 0;
        break;
      }
      case 'llm/retry':
        retries.push({ ts, message: d.failure?.message || '', code: d.failure?.code || '', retryId: d.retryId, turn: d.turn, step: d.step });
        break;
      case 'session/title':
        if (d.title) titles.push({ ts, title: d.title });
        break;
      case 'team/member': {
        const m = d.member || {};
        if (m.id) teamMembers.set(m.id, { name: m.name || 'subagent', description: m.description || '' });
        break;
      }
      case 'subagent/descriptor':
        descriptor = d;
        break;
      default:
        break;
    }
  }

  // ---- turns
  const turnNums = [...turnStart.keys()].sort((a, b) => a - b);
  const turnNumToIdx = new Map(turnNums.map((n, i) => [n, i]));
  const turns = [];
  const spans = [];
  const errors = [];
  const contentIndex = [];

  turnNums.forEach((num, i) => {
    const startTs = turnStart.get(num) ?? 0;
    const endInfo = turnEnd.get(num);
    const nextNum = turnNums[i + 1];
    const nextStart = nextNum != null ? turnStart.get(nextNum) : null;
    const endTs = endInfo?.ts ?? nextStart ?? lastTs;
    const msgs = userMsgs.filter((m) => m.ts >= startTs && (endInfo ? m.ts <= endInfo.ts : nextStart ? m.ts < nextStart : true));
    const primary = msgs.find((m) => m.kind === 'user') || null;
    const src = primary || msgs[0] || null;
    const promptText = src ? src.text : '';
    let kind = primary ? 'user' : src ? 'background' : 'empty';
    if (promptText.trimStart().startsWith('/')) kind = 'command';
    const turn = {
      id: `turn-${i}`,
      index: i,
      promptId: null,
      kind,
      prompt: truncate(promptText, 20000),
      promptLength: promptText.length,
      startTs,
      endTs,
      durationMs: 0,
      llmCount: 0,
      toolCount: 0,
      skillCount: 0,
      tokens: zeroTokens(),
      errors: 0,
    };
    turns.push(turn);
    spans.push({
      id: `turn-${i}`,
      parentId: null,
      kind: 'turn',
      name: kind === 'user' ? 'Turn' : kind === 'background' ? 'Background notification' : kind === 'command' ? 'Slash command' : 'Turn',
      label: truncate(promptText.replace(/\s+/g, ' ').trim(), 120) || `Turn ${num}`,
      startTs,
      endTs,
      durationMs: 0,
      depth: 0,
      turnIndex: i,
      detail: { prompt: truncate(promptText, 20000), promptLength: promptText.length, promptId: null, kind },
    });
  });

  // ---- llm spans (one per step)
  const stepKeys = [...stepStart.keys()].sort((a, b) => (stepStart.get(a) ?? 0) - (stepStart.get(b) ?? 0));
  const llmSpanIdByStep = new Map();
  const headerCfg = headers[headers.length - 1]?.header?.config || {};
  const modelAt = (ts) => {
    let m = null;
    for (const x of modelTimeline) if ((x.ts ?? 0) <= ts) m = x;
    return m;
  };

  for (const key of stepKeys) {
    const [tn, sn] = key.split(':').map(Number);
    const ti = turnNumToIdx.get(tn);
    if (ti == null) continue;
    const startTs = stepStart.get(key) ?? 0;
    const ams = assistantByStep.get(key) || [];
    const lastAmTs = ams.length ? Math.max(...ams.map((a) => a.ts ?? 0)) : startTs;
    const endTs = Math.max(stepEnd.get(key) ?? lastAmTs, startTs);
    const content = ams.flatMap((a) => a.message?.content || []);
    const reasoning = content.filter((b) => b.type === 'reasoning').map((b) => b.text || '');
    const texts = content.filter((b) => b.type === 'text').map((b) => b.text || '');
    const toolBlocks = content.filter((b) => b.type === 'tool-call');
    const tokens = sumTokens(ams.map((a) => usageTokens(a.usage)));
    const mi = modelAt(startTs);
    const model = mi?.model || headerCfg.model || null;
    const spanId = `llm-${tn}-${sn}`;
    llmSpanIdByStep.set(key, spanId);
    const thinkingChars = reasoning.reduce((a, s) => a + s.length, 0);
    const textChars = texts.reduce((a, s) => a + s.length, 0);
    const toolUseChars = toolBlocks.reduce((a, b) => a + (b.arguments ? String(b.arguments).length : 0), 0);
    const promptSize = tokens.input + tokens.cache_read + tokens.cache_write;
    spans.push({
      id: spanId,
      parentId: `turn-${ti}`,
      kind: 'llm',
      name: model || 'llm_request',
      label: `${model || 'unknown model'}`,
      startTs,
      endTs,
      durationMs: Math.max(0, endTs - startTs),
      depth: 1,
      turnIndex: ti,
      tokens,
      detail: {
        model,
        requestId: null,
        querySource: null,
        stopReason: findFinishReason(ams),
        effort: headerCfg.reasoningEffort ?? null,
        durationMs: Math.max(0, endTs - startTs),
        tokens,
        promptSize,
        thinkingMs: 0,
        thinking: truncate(reasoning.join('\n\n'), 3000),
        texts: truncate(texts.join('\n\n'), 3000),
        toolUses: toolBlocks.length,
        toolUseIds: toolBlocks.map((b) => b.id),
        inputTail: null,
        maxTokens: headerCfg.maxTokens ?? null,
        betas: [],
        thinkingChars,
        textChars,
        toolUseChars,
      },
    });
    const t = turns[ti];
    t.llmCount++;
    addTokens(t.tokens, tokens);

    // content index for the assistant side of this step
    if (thinkingChars) contentIndex.push({ spanId, category: 'thinking', subcategory: null, chars: thinkingChars, ts: startTs, label: 'reasoning' });
    if (textChars) contentIndex.push({ spanId, category: 'text', subcategory: null, chars: textChars, ts: startTs, label: 'assistant text' });
    if (toolUseChars) contentIndex.push({ spanId, category: 'tool_use', subcategory: null, chars: toolUseChars, ts: startTs, label: `${toolBlocks.length} tool_use input` });
  }

  // ---- tool spans
  for (const c of toolCalls) {
    const ti = turnNumToIdx.get(c.turn);
    if (ti == null) continue;
    const res = toolResults.get(c.callId);
    const job = jobs.get(c.callId);
    const startTs = c.ts ?? job?.startedAt ?? 0;
    const endTs = Math.max(res?.ts ?? job?.finishedAt ?? startTs, startTs);
    const args = parseArgs(c.argsRaw);
    const toolName = normalizeToolName(c.name);
    const category = classifyTool(toolName);
    const inputSummary = summarizeToolInput(toolName, args);
    const inputFull = truncate(JSON.stringify(args, null, 2), 8000);
    const inputChars = typeof c.argsRaw === 'string' ? c.argsRaw.length : JSON.stringify(args).length;
    const outputText = res ? textOf(res.content) : '';
    const outputChars = outputText.length;
    const spanId = `tool-${c.callId}`;
    spans.push({
      id: spanId,
      parentId: `turn-${ti}`,
      kind: 'tool',
      toolName,
      toolCategory: category,
      name: toolName,
      label: `${toolName}${inputSummary ? ` · ${truncate(inputSummary, 80)}` : ''}`,
      startTs,
      endTs,
      durationMs: Math.max(0, endTs - startTs),
      depth: 1,
      turnIndex: ti,
      isError: !!res?.isError,
      detail: {
        toolName,
        category,
        toolUseId: c.callId,
        durationMs: Math.max(0, endTs - startTs),
        pending: !res,
        input: inputSummary,
        inputFull,
        output: truncate(outputText, 6000),
        stderr: '',
        isError: !!res?.isError,
        permissionDecision: null,
        inputChars,
        outputChars,
        jobKind: job?.kind ?? null,
        jobStatus: job?.status ?? null,
      },
    });
    const t = turns[ti];
    t.toolCount++;
    if (res?.isError) t.errors++;
    contentIndex.push({
      spanId,
      category: 'tool_result',
      subcategory: category,
      chars: outputChars,
      ts: endTs,
      label: `${toolName}${inputSummary ? ` · ${truncate(inputSummary, 60)}` : ''}`,
    });
    if (res?.isError) {
      errors.push({
        errorId: `err-${c.callId}`,
        type: 'tool_error',
        spanId,
        turnIndex: ti,
        ts: endTs,
        toolUseId: c.callId,
        toolName,
        message: truncate(outputText || 'tool error', 500),
      });
    }
  }

  // ---- compaction spans
  for (const c of compactions) {
    const ti = turnNumToIdx.get(c.turn);
    const startTs = c.startTs ?? 0;
    const endTs = c.endTs ?? startTs;
    spans.push({
      id: `compact-${c.id}`,
      parentId: null,
      kind: 'compact',
      name: 'compaction',
      label: `compaction · 摘要 ${c.summaryChars.toLocaleString()} 字符`,
      startTs,
      endTs,
      durationMs: Math.max(0, endTs - startTs),
      depth: 0,
      turnIndex: ti ?? null,
      detail: { compactionId: c.id, summaryChars: c.summaryChars, prunedTokens: c.preTokens, source: 'dsh' },
    });
    if (c.summaryChars) {
      contentIndex.push({
        spanId: `compact-${c.id}`,
        category: 'attachment',
        subcategory: 'compaction',
        chars: c.summaryChars,
        ts: endTs,
        label: 'compaction summary',
      });
    }
  }

  // ---- errors: turn failures + llm retries
  for (const num of turnNums) {
    const end = turnEnd.get(num);
    if (end?.reason?.kind === 'error') {
      const ti = turnNumToIdx.get(num);
      errors.push({
        errorId: `err-turn-${num}`,
        type: 'turn_error',
        spanId: `turn-${ti}`,
        turnIndex: ti,
        ts: end.ts,
        message: truncate(end.reason?.error?.message || 'turn error', 500),
      });
    }
  }
  // llm retries are transient (a retried step usually succeeds) — keep the count, not as errors
  // (kept in stats.llmRetries below)

  // ---- content index: user prompts / injected context
  for (const m of userMsgs) {
    let ti = -1;
    for (const t of turns) if (m.ts >= t.startTs) ti = t.index;
    const isUser = m.kind === 'user';
    contentIndex.push({
      spanId: ti >= 0 ? `turn-${ti}` : null,
      category: isUser ? 'user' : 'attachment',
      subcategory: isUser ? null : m.kind,
      chars: m.chars,
      ts: m.ts,
      label: truncate(m.text.replace(/\s+/g, ' ').trim(), 80),
    });
  }
  if (sysMsgs.length) {
    const text = sysMsgs.flatMap((s) => (s.content || []).map((b) => b.text || '')).join('\n');
    contentIndex.push({
      spanId: turns.length ? 'turn-0' : null,
      category: 'attachment',
      subcategory: 'system',
      chars: text.length,
      ts: sysMsgs[0].ts,
      label: 'system prompt',
    });
  }

  // ---- turn durations (max of children)
  for (const t of turns) {
    let end = t.endTs || t.startTs;
    for (const s of spans) if (s.turnIndex === t.index && s.endTs > end) end = s.endTs;
    t.endTs = end;
    t.durationMs = Math.max(0, end - t.startTs);
  }
  for (const s of spans) {
    if (s.kind === 'turn') {
      s.endTs = turns[s.turnIndex]?.endTs ?? s.endTs;
      s.durationMs = 0;
    }
  }

  // ---- contextShape
  let contextShape = null;
  const sys = sysMsgs[0];
  const hdr = headers[headers.length - 1]?.header;
  if (sys || hdr) {
    const systemBlocks = (sys?.content || []).map((b) => ({ chars: (b.text || '').length, preview: truncate((b.text || '').slice(0, 240), 240) }));
    const tools = (hdr?.tools || []).map((t) => ({ name: t.name || '?', chars: JSON.stringify(t).length, descChars: (t.description || '').length }));
    contextShape = {
      shapeHash: null,
      systemChars: systemBlocks.reduce((a, b) => a + b.chars, 0),
      systemBlocks,
      tools,
      toolsChars: tools.reduce((a, t) => a + t.chars, 0),
      toolsCount: tools.length,
    };
  }

  // ---- models / tokens / totals
  const models = [...new Set(modelTimeline.map((m) => m.model).filter(Boolean))];
  if (!models.length && headerCfg.model) models.push(headerCfg.model);
  const llmSpans = spans.filter((s) => s.kind === 'llm');
  const tokens = sumTokens(llmSpans.map((s) => s.tokens));
  const startTs = firstTs === Infinity ? 0 : firstTs;
  const endTs = lastTs === -Infinity ? 0 : lastTs;
  const title = titles.length ? titles[titles.length - 1].title : truncate((userMsgs.find((m) => m.kind === 'user')?.text || sessionId).replace(/\s+/g, ' ').trim(), 60);

  const session = {
    sessionId,
    title,
    project: cwd,
    cwd,
    version: metaEntry.version != null ? `${metaEntry.version} (dsh)` : null,
    gitBranch: null,
    models,
    startedAt: startTs ? new Date(startTs).toISOString() : null,
    endedAt: endTs ? new Date(endTs).toISOString() : null,
    startTs,
    endTs,
    durationMs: Math.max(0, endTs - startTs),
    tokens,
    cost: { cost_usd: null, cost_source: 'unknown', models: [] },
    stats: {
      turns: turns.length,
      llmCalls: llmSpans.length,
      toolCalls: spans.filter((s) => s.kind === 'tool').length,
      subagents: 0,
      errors: errors.length,
      toolErrors: spans.filter((s) => s.kind === 'tool' && s.isError).length,
      llmRetries: retries.length,
    },
    turns,
    spans,
    errors,
    subagents: [],
    contextShape,
    contentIndex,
    source: 'dsh',
    _parentSession: metaEntry.parentSession ?? null,
    _origin: metaEntry.origin ?? null,
    _delegationDepth: metaEntry.delegationDepth ?? 0,
    _agentPreset: metaEntry.agentPreset ?? null,
    _teamMembers: teamMembers,
    _descriptor: descriptor,
  };
  applyCallStats(session);
  syncTurnCallCounts(session);
  return session;
}

/** Parse a dsh session and merge its child sessions (parentSession === this id) as subagent spans. */
export function parseDshSessionFile(file, { childFiles = [] } = {}) {
  const session = buildSession(readEntries(file), file);
  const teamMembers = session._teamMembers || new Map();
  delete session._teamMembers;
  delete session._descriptor;
  delete session._parentSession;
  delete session._origin;
  delete session._delegationDepth;
  delete session._agentPreset;
  if (!childFiles.length) return session;

  for (const cf of childFiles) {
    let child;
    try {
      child = buildSession(readEntries(cf), cf);
    } catch {
      continue;
    }
    const childMeta = child;
    const agentSpanId = `agent-${child.sessionId}`;
    const agentStart = child.startTs;
    let parentTurnIndex = null;
    let parentSpanId = null;
    for (const t of session.turns) {
      if (agentStart >= t.startTs) {
        parentTurnIndex = t.index;
        parentSpanId = t.id;
      }
    }
    const member = teamMembers.get(child.sessionId) || null;
    const descriptor = childMeta._descriptor || null;
    const name = member?.name || descriptor?.label || child.title || 'subagent';
    const description = member?.description || descriptor?.label || '';
    const childLlm = child.spans.filter((s) => s.kind === 'llm');
    const childTool = child.spans.filter((s) => s.kind === 'tool');

    session.spans.push({
      id: agentSpanId,
      parentId: parentSpanId,
      kind: 'subagent',
      name,
      label: `${name}${description ? ` · ${truncate(description, 60)}` : ''}`,
      startTs: child.startTs,
      endTs: child.endTs,
      durationMs: child.durationMs,
      depth: 2,
      turnIndex: parentTurnIndex,
      tokens: child.tokens,
      detail: {
        agentId: child.sessionId,
        agentType: childMeta._origin || 'subagent',
        name,
        description,
        model: descriptor?.agentModel || child.models[0] || null,
        spawnDepth: childMeta._delegationDepth ?? 1,
        requestShape: null,
        llmCalls: childLlm.length,
        toolCalls: childTool.length,
        tokens: child.tokens,
        finished: true,
        transcript: path.relative(path.dirname(file), cf),
      },
    });

    for (const cs of child.spans) {
      if (cs.kind !== 'llm' && cs.kind !== 'tool' && cs.kind !== 'compact') continue;
      session.spans.push({
        ...cs,
        id: `${agentSpanId}:${cs.id}`,
        parentId: cs.kind === 'compact' ? null : agentSpanId,
        depth: cs.kind === 'llm' ? 3 : cs.kind === 'tool' ? 4 : 0,
        turnIndex: parentTurnIndex,
      });
    }
    for (const ci of child.contentIndex) {
      session.contentIndex.push({
        ...ci,
        spanId: ci.spanId ? `${agentSpanId}:${ci.spanId}` : null,
        agentId: child.sessionId,
        agentName: name,
      });
    }
    for (const e of child.errors) {
      session.errors.push({
        ...e,
        errorId: `${agentSpanId}:${e.errorId}`,
        spanId: e.spanId ? `${agentSpanId}:${e.spanId}` : null,
        turnIndex: parentTurnIndex,
      });
    }
    session.subagents.push({
      agentId: child.sessionId,
      name,
      agentType: childMeta._origin || 'subagent',
      description,
      model: descriptor?.agentModel || child.models[0] || null,
      spanId: agentSpanId,
      parentSpanId,
      llmCalls: childLlm.length,
      toolCalls: childTool.length,
      tokens: child.tokens,
      durationMs: child.durationMs,
      startTs: child.startTs,
      endTs: child.endTs,
    });
  }

  // refresh stats so they include the merged subagents
  session.stats.subagents = session.subagents.length;
  session.stats.errors = session.errors.length;
  applyCallStats(session);
  syncTurnCallCounts(session);
  return session;
}
