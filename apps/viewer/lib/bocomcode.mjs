// BocomCode (opencode v2 fork) local reader.
// Data lives in ~/.bocomcode/work/data/bocom-agent.db (SQLite):
//   session_v2      — sessions (id, parent_id, directory, title, version, model, tokens_*, cost, agent)
//   session_message — user / assistant / synthetic / idle / model-switched / agent-switched
//   session_part    — reasoning / text / tool parts, attached to a message
// Everything is JSON in text columns, so this maps straight onto the AgentLens session model.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

function jparse(s) {
  if (!s) return null;
  if (typeof s === 'object') return s;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function classifyTool(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'shell' || n === 'bash' || n === 'exec' || n === 'terminal') return 'shell';
  if (n === 'read' || n === 'view' || n === 'list' || n === 'glob' || n === 'ls') return 'file_read';
  if (n === 'write' || n === 'edit' || n === 'patch' || n === 'apply_patch' || n === 'multiedit') return 'file_edit';
  if (n === 'grep' || n === 'search' || n === 'find') return 'search';
  if (n === 'web_fetch' || n === 'web_search' || n === 'fetch' || n === 'browse') return 'web';
  if (n === 'skill' || n === 'skill_load') return 'skill';
  if (n === 'subagent' || n === 'task' || n === 'agent') return 'agent';
  if (n.startsWith('mcp')) return 'mcp';
  return 'other';
}

function summarizeInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const n = String(name || '').toLowerCase();
  if (n === 'shell' || n === 'bash') return truncate(String(input.command || input.cmd || ''), 300);
  if (input.path) return String(input.path);
  if (input.file_path) return String(input.file_path);
  if (input.pattern) return String(input.pattern);
  if (input.description) return String(input.description);
  if (input.query || input.url) return String(input.query || input.url);
  const first = Object.entries(input)
    .slice(0, 2)
    .map(([k, v]) => `${k}=${truncate(typeof v === 'string' ? v : JSON.stringify(v), 80)}`);
  return first.join(' ');
}

function partText(data) {
  const state = data?.state;
  if (!state) return '';
  const c = state.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === 'string' ? b : b?.text || '')).filter(Boolean).join('\n');
  if (typeof state.output === 'string') return state.output;
  if (state.output != null) return JSON.stringify(state.output);
  return '';
}

function partError(data) {
  const e = data?.state?.error;
  if (!e) return '';
  if (typeof e === 'string') return e;
  return [e.type, e.message].filter(Boolean).join(': ') || JSON.stringify(e);
}

const DB_FILE = (dataDir) => path.join(dataDir, 'bocom-agent.db');

/** List bocomcode sessions (main + subagent). */
export function listBocomcodeSessions(dataDir) {
  const file = DB_FILE(dataDir);
  if (!fs.existsSync(file)) return [];
  let rows = [];
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    rows = db.prepare(
      'select id, parent_id, directory, title, version, agent, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated from session_v2 order by time_created'
    ).all();
    db.close();
  } catch {
    return [];
  }
  return rows.map((r) => {
    const m = jparse(r.model) || {};
    return {
      sessionId: r.id,
      parentId: r.parent_id || null,
      directory: r.directory || null,
      title: r.title || '',
      version: r.version || null,
      agent: r.agent || null,
      model: m.id || null,
      provider: m.providerID || null,
      cost: r.cost || 0,
      timeCreated: r.time_created ?? null,
      timeUpdated: r.time_updated ?? null,
    };
  });
}

/** Parse one bocomcode session file into the AgentLens session model (main session only). */
function buildSession(db, sid) {
  const srow = db.prepare('select * from session_v2 where id = ?').get(sid);
  if (!srow) return null;
  const modelJson = jparse(srow.model) || {};
  const models = [modelJson.id].filter(Boolean);

  const msgs = db.prepare('select id, type, seq, time_created, time_updated, data from session_message where session_id = ? order by seq, time_created').all(sid);
  const partRows = db.prepare('select message_id, ordinal, type, call_id, time_created, time_updated, data from session_part where session_id = ? order by message_id, ordinal').all(sid);
  const partsByMsg = new Map();
  for (const p of partRows) {
    if (!partsByMsg.has(p.message_id)) partsByMsg.set(p.message_id, []);
    partsByMsg.get(p.message_id).push(p);
  }

  const turns = [];
  const spans = [];
  const errors = [];
  const contentIndex = [];
  const llmSpans = [];
  let curTurn = -1;

  const startTurn = (msg, kind, text) => {
    const startTs = msg.time_created ?? 0;
    const turn = {
      id: `turn-${turns.length}`,
      index: turns.length,
      promptId: null,
      kind,
      prompt: truncate(text || '', 20000),
      promptLength: (text || '').length,
      startTs,
      endTs: startTs,
      durationMs: 0,
      llmCount: 0,
      toolCount: 0,
      skillCount: 0,
      tokens: zeroTokens(),
      errors: 0,
    };
    turns.push(turn);
    spans.push({
      id: turn.id,
      parentId: null,
      kind: 'turn',
      name: kind === 'user' ? 'Turn' : 'Background notification',
      label: truncate((text || '').replace(/\s+/g, ' ').trim(), 120) || `Turn ${turns.length}`,
      startTs,
      endTs: startTs,
      durationMs: 0,
      depth: 0,
      turnIndex: turn.index,
      detail: { prompt: truncate(text || '', 20000), promptLength: (text || '').length, promptId: null, kind },
    });
    contentIndex.push({
      spanId: turn.id,
      category: kind === 'user' ? 'user' : 'attachment',
      subcategory: kind === 'user' ? null : kind,
      chars: (text || '').length,
      ts: startTs,
      label: truncate((text || '').replace(/\s+/g, ' ').trim(), 80),
    });
    curTurn = turn.index;
  };

  for (const msg of msgs) {
    const data = jparse(msg.data) || {};
    if (msg.type === 'user') {
      startTurn(msg, 'user', data.text || '');
      continue;
    }
    if (msg.type === 'synthetic') {
      const src = data.metadata?.source || 'synthetic';
      startTurn(msg, 'background', data.text || '');
      contentIndex[contentIndex.length - 1].subcategory = src;
      continue;
    }
    if (msg.type === 'system') {
      // system prompt-ish message — count as attachment content only
      contentIndex.push({ spanId: curTurn >= 0 ? `turn-${curTurn}` : null, category: 'attachment', subcategory: 'system', chars: String(data.text || '').length, ts: msg.time_created, label: 'system message' });
      continue;
    }
    if (msg.type !== 'assistant') continue;
    if (curTurn < 0) startTurn({ time_created: msg.time_created }, 'background', '');

    const t = data.time || {};
    const startTs = t.created ?? msg.time_created ?? 0;
    const endTs = Math.max(t.completed ?? t.streamed ?? msg.time_updated ?? startTs, startTs);
    const tk = data.tokens || {};
    const tokens = {
      input: tk.input || 0,
      output: tk.output || 0,
      reasoning: tk.reasoning || 0,
      cache_read: tk.cache?.read || 0,
      cache_write: tk.cache?.write || 0,
    };
    const parts = partsByMsg.get(msg.id) || [];
    const reasoning = parts.filter((p) => p.type === 'reasoning').map((p) => jparse(p.data)?.text || '');
    const texts = parts.filter((p) => p.type === 'text').map((p) => jparse(p.data)?.text || '');
    const toolParts = parts.filter((p) => p.type === 'tool').map((p) => ({ row: p, pd: jparse(p.data) || {} }));
    const toolCallIdOf = (t) => t.pd.id || t.row.call_id || `${msg.id}-${t.row.ordinal}`;
    const model = data.model?.id || modelJson.id || null;
    const spanId = `llm-${msg.id}`;
    const llmSpan = {
      id: spanId,
      parentId: `turn-${curTurn}`,
      kind: 'llm',
      name: model || 'llm_request',
      label: model || 'unknown model',
      startTs,
      endTs,
      durationMs: Math.max(0, endTs - startTs),
      depth: 1,
      turnIndex: curTurn,
      tokens,
      detail: {
        model,
        requestId: msg.id,
        querySource: null,
        stopReason: data.finish || null,
        effort: null,
        durationMs: Math.max(0, endTs - startTs),
        tokens,
        promptSize: tokens.input + tokens.cache_read + tokens.cache_write,
        thinkingMs: 0,
        thinking: truncate(reasoning.join('\n\n'), 3000),
        texts: truncate(texts.join('\n\n'), 3000),
        toolUses: toolParts.length,
        toolUseIds: toolParts.map(toolCallIdOf),
        inputTail: null,
        maxTokens: null,
        betas: [],
        thinkingChars: reasoning.reduce((a, s) => a + s.length, 0),
        textChars: texts.reduce((a, s) => a + s.length, 0),
        toolUseChars: 0,
      },
    };
    spans.push(llmSpan);
    llmSpans.push(llmSpan);
    const turn = turns[curTurn];
    turn.llmCount++;
    addTokens(turn.tokens, tokens);

    if (llmSpan.detail.thinkingChars) contentIndex.push({ spanId, category: 'thinking', subcategory: null, chars: llmSpan.detail.thinkingChars, ts: startTs, label: 'reasoning' });
    if (llmSpan.detail.textChars) contentIndex.push({ spanId, category: 'text', subcategory: null, chars: llmSpan.detail.textChars, ts: startTs, label: 'assistant text' });

    for (const tp of toolParts) {
      const p = tp.row;
      const pd = tp.pd;
      const st = pd.state || {};
      const inputObj = st.input || {};
      const inputFull = truncate(JSON.stringify(inputObj, null, 2), 8000);
      const toolName = normalizeToolName(pd.name);
      const inputSummary = summarizeInput(toolName, inputObj);
      const output = partText(pd);
      const errMsg = partError(pd);
      const isError = st.status === 'error' || !!errMsg;
      const pt = pd.time || {};
      const pStart = pt.created ?? p.time_created ?? startTs;
      const pEnd = Math.max(pt.completed ?? pt.ran ?? p.time_updated ?? pStart, pStart);
      const callId = toolCallIdOf(tp);
      const tspanId = `tool-${callId}`;
      const category = classifyTool(toolName);
      spans.push({
        id: tspanId,
        parentId: `turn-${curTurn}`,
        kind: 'tool',
        toolName,
        toolCategory: category,
        name: toolName,
        label: `${toolName}${inputSummary ? ` · ${truncate(inputSummary, 80)}` : ''}`,
        startTs: pStart,
        endTs: pEnd,
        durationMs: Math.max(0, pEnd - pStart),
        depth: 1,
        turnIndex: curTurn,
        isError,
        detail: {
          toolName,
          category,
          toolUseId: callId,
          durationMs: Math.max(0, pEnd - pStart),
          pending: st.status === 'running' || st.status === 'pending',
          input: inputSummary,
          inputFull,
          output: truncate(output, 6000),
          stderr: errMsg,
          isError,
          permissionDecision: null,
          inputChars: JSON.stringify(inputObj).length,
          outputChars: output.length,
        },
      });
      turn.toolCount++;
      llmSpan.detail.toolUseChars += JSON.stringify(inputObj).length;
      contentIndex.push({ spanId: tspanId, category: 'tool_use', subcategory: null, chars: JSON.stringify(inputObj).length, ts: pStart, label: `${toolName} args` });
      contentIndex.push({ spanId: tspanId, category: 'tool_result', subcategory: category, chars: output.length, ts: pEnd, label: `${toolName}${inputSummary ? ` · ${truncate(inputSummary, 60)}` : ''}` });
      if (isError) {
        errors.push({
          errorId: `err-${callId}`,
          type: 'tool_error',
          spanId: tspanId,
          turnIndex: curTurn,
          ts: pEnd,
          toolUseId: callId,
          toolName,
          message: truncate(errMsg || 'tool error', 500),
        });
        turn.errors++;
      }
    }
  }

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

  const tokens = sumTokens(llmSpans.map((s) => s.tokens));
  const startTs = turns.length ? Math.min(...turns.map((t) => t.startTs)) : srow.time_created || 0;
  const endTs = Math.max(...turns.map((t) => t.endTs), ...spans.map((s) => s.endTs || 0), startTs);
  const title = srow.title || truncate((turns.find((t) => t.kind === 'user')?.prompt || sid).replace(/\s+/g, ' ').trim(), 60);
  const costUsd = typeof srow.cost === 'number' ? srow.cost : null;

  const session = {
    sessionId: sid,
    title,
    project: srow.directory || null,
    cwd: srow.directory || null,
    version: srow.version || null,
    gitBranch: null,
    models,
    startedAt: startTs ? new Date(startTs).toISOString() : null,
    endedAt: endTs ? new Date(endTs).toISOString() : null,
    startTs,
    endTs,
    durationMs: Math.max(0, endTs - startTs),
    tokens,
    cost: { cost_usd: costUsd || null, cost_source: costUsd ? 'agent_reported' : 'unknown', models: [] },
    stats: {
      turns: turns.length,
      llmCalls: llmSpans.length,
      toolCalls: spans.filter((s) => s.kind === 'tool').length,
      subagents: 0,
      errors: errors.length,
      toolErrors: spans.filter((s) => s.kind === 'tool' && s.isError).length,
    },
    turns,
    spans,
    errors,
    subagents: [],
    contextShape: null,
    contentIndex,
    source: 'bocomcode',
  };
  applyCallStats(session);
  syncTurnCallCounts(session);
  return session;
}

/** Parse one bocomcode session, merging child sessions (parent_id) as subagent spans. */
export function parseBocomcodeSession(dataDir, sessionId) {
  const file = DB_FILE(dataDir);
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  let session;
  try {
    session = buildSession(db, sessionId);
    if (!session) return null;
    const children = db.prepare('select id, title, agent from session_v2 where parent_id = ?').all(sessionId);
    for (const ch of children) {
      let cs;
      try {
        cs = buildSession(db, ch.id);
      } catch {
        cs = null;
      }
      if (!cs) continue;
      const agentSpanId = `agent-${cs.sessionId}`;
      let parentTurnIndex = null;
      let parentSpanId = null;
      for (const t of session.turns) {
        if (cs.startTs >= t.startTs) {
          parentTurnIndex = t.index;
          parentSpanId = t.id;
        }
      }
      const name = ch.agent || cs.title || 'subagent';
      session.spans.push({
        id: agentSpanId,
        parentId: parentSpanId,
        kind: 'subagent',
        name,
        label: `${name}${cs.title ? ` · ${truncate(cs.title, 60)}` : ''}`,
        startTs: cs.startTs,
        endTs: cs.endTs,
        durationMs: cs.durationMs,
        depth: 2,
        turnIndex: parentTurnIndex,
        tokens: cs.tokens,
        detail: {
          agentId: cs.sessionId,
          agentType: ch.agent || 'subagent',
          name,
          description: cs.title,
          model: cs.models[0] || null,
          spawnDepth: 1,
          requestShape: null,
          llmCalls: cs.stats.llmCalls,
          toolCalls: cs.stats.toolCalls,
          tokens: cs.tokens,
          finished: true,
          transcript: `session_v2/${cs.sessionId}`,
        },
      });
      for (const sp of cs.spans) {
        if (sp.kind !== 'llm' && sp.kind !== 'tool') continue;
        session.spans.push({ ...sp, id: `${agentSpanId}:${sp.id}`, parentId: agentSpanId, depth: sp.kind === 'llm' ? 3 : 4, turnIndex: parentTurnIndex });
      }
      for (const ci of cs.contentIndex) {
        session.contentIndex.push({ ...ci, spanId: ci.spanId ? `${agentSpanId}:${ci.spanId}` : null, agentId: cs.sessionId, agentName: name });
      }
      for (const e of cs.errors) {
        session.errors.push({ ...e, errorId: `${agentSpanId}:${e.errorId}`, spanId: e.spanId ? `${agentSpanId}:${e.spanId}` : null, turnIndex: parentTurnIndex });
      }
      session.subagents.push({
        agentId: cs.sessionId,
        name,
        agentType: ch.agent || 'subagent',
        description: cs.title,
        model: cs.models[0] || null,
        spanId: agentSpanId,
        parentSpanId,
        llmCalls: cs.stats.llmCalls,
        toolCalls: cs.stats.toolCalls,
        tokens: cs.tokens,
        durationMs: cs.durationMs,
        startTs: cs.startTs,
        endTs: cs.endTs,
      });
    }
    session.stats.subagents = session.subagents.length;
    session.stats.errors = session.errors.length;
    applyCallStats(session);
    syncTurnCallCounts(session);
  } finally {
    db.close();
  }
  return session;
}
