// Antigravity (Google Antigravity IDE) local conversation reader.
// Conversations live in ~/.gemini/antigravity/conversations/<id>.db (SQLite) with protobuf-encoded
// step payloads; the conversation list lives in ~/.gemini/antigravity/conversation_summaries.db.
// This module decodes the protobuf blobs with a tiny wire-format reader (no schema) and maps the
// result into the same normalized session model that transcript.mjs / dsh.mjs produce.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeToolName, applyCallStats, syncTurnCallCounts } from '../public/call-stats.ts';
import type {
  ContentItem,
  ContextShape,
  Session,
  SessionDraft,
  SessionError,
  Span,
  SpanDetail,
  Tokens,
  ToolCategory,
  Turn,
  TurnKind,
} from '../public/types.ts';

const truncate = (s: unknown, n = 4000): string => {
  if (typeof s !== 'string') return '';
  return s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars]` : s;
};

const zeroTokens = (): Tokens => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 });
function addTokens(a: Tokens, b: Tokens | null | undefined): Tokens {
  if (!b) return a;
  a.input += b.input || 0;
  a.output += b.output || 0;
  a.cache_read += b.cache_read || 0;
  a.cache_write += b.cache_write || 0;
  a.reasoning += b.reasoning || 0;
  return a;
}
function sumTokens(list: readonly (Tokens | null | undefined)[]): Tokens {
  const t = zeroTokens();
  for (const x of list) if (x) addTokens(t, x);
  return t;
}

// ---------------------------------------------------------------- protobuf wire format

interface ProtoField {
  f: number;
  w: number;
  v?: number;
  b?: Buffer;
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value);
  return Buffer.alloc(0);
}

function readVarint(buf: Buffer, pos: number): [number, number] {
  let shift = 0n;
  let val = 0n;
  while (pos < buf.length) {
    const b = buf[pos++] as number;
    val |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return [Number(val), pos];
    shift += 7n;
    if (shift > 70n) throw new Error('varint too long');
  }
  throw new Error('eof');
}

/** Decode one protobuf message into [{ f: fieldNumber, w: wireType, v?: number, b?: Buffer }]. */
function fields(buf: Buffer): ProtoField[] {
  const out: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag: number;
    let p: number;
    try {
      [tag, p] = readVarint(buf, pos);
    } catch {
      break;
    }
    pos = p;
    const f = tag >> 3;
    const w = tag & 7;
    if (w === 0) {
      let v: number;
      [v, pos] = readVarint(buf, pos);
      out.push({ f, w, v });
    } else if (w === 1) {
      out.push({ f, w, b: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (w === 5) {
      out.push({ f, w, b: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else if (w === 2) {
      let len: number;
      [len, pos] = readVarint(buf, pos);
      out.push({ f, w, b: buf.subarray(pos, pos + len) });
      pos += len;
    } else break;
  }
  return out;
}

const getField = (buf: Buffer | null | undefined, n: number): Buffer | null =>
  (buf ? fields(buf) : []).find((x) => x.f === n && x.w === 2)?.b || null;
const getVarint = (buf: Buffer | null | undefined, n: number): number | null =>
  (buf ? fields(buf) : []).find((x) => x.f === n && x.w === 0)?.v ?? null;

const looksText = (s: string): boolean => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s);

/** Collect printable strings from a protobuf subtree. */
function collectStrings(buf: Buffer | null | undefined, out: string[] = [], depth = 0): string[] {
  if (!buf || depth > 6) return out;
  let fs2: ProtoField[];
  try {
    fs2 = fields(buf);
  } catch {
    return out;
  }
  for (const x of fs2) {
    if (x.w !== 2 || !x.b) continue;
    const s = x.b.toString('utf8');
    if (s.length && looksText(s)) out.push(s);
    else collectStrings(x.b, out, depth + 1);
  }
  return out;
}

function decodeTs(buf: Buffer | null): number | null {
  if (!buf) return null;
  const sec = getVarint(buf, 1);
  const nanos = getVarint(buf, 2);
  if (sec == null) return null;
  return sec * 1000 + Math.floor((nanos || 0) / 1e6);
}

// ---------------------------------------------------------------- tool helpers

function classifyStepTool(name: string): ToolCategory {
  const n = String(name || '').toLowerCase();
  if (n === 'run_command' || n === 'run_shell' || n === 'bash') return 'shell';
  if (n.startsWith('view_') || n === 'read_file' || n === 'read') return 'file_read';
  if (n.startsWith('write_') || n.startsWith('edit_') || n === 'write_to_file' || n === 'edit_file' || n === 'apply_diff') return 'file_edit';
  if (n.includes('search') || n.includes('list_dir') || n === 'find_by_name' || n === 'list_dir') return 'search';
  if (n.includes('web') || n.includes('fetch') || n.includes('browser')) return 'web';
  if (n.includes('subagent') || n.includes('invoke_subagent') || n.includes('task')) return 'agent';
  if (n.includes('skill')) return 'skill';
  if (n.startsWith('mcp')) return 'mcp';
  return 'other';
}

function summarizeArgs(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const args = input as Record<string, unknown>;
  if (typeof args.CommandLine === 'string') return truncate(args.CommandLine, 300);
  if (typeof args.AbsolutePath === 'string') return args.AbsolutePath;
  if (typeof args.SearchDirectory === 'string') return `${args.Pattern || ''} ${args.SearchDirectory}`.trim();
  if (typeof args.DirectoryPath === 'string') return args.DirectoryPath;
  if (typeof args.Query === 'string') return args.Query;
  if (typeof args.toolSummary === 'string') return args.toolSummary;
  const first = Object.entries(args)
    .filter(([k]) => !['toolAction', 'toolSummary'].includes(k))
    .slice(0, 2)
    .map(([k, v]) => `${k}=${truncate(typeof v === 'string' ? v : JSON.stringify(v), 80)}`);
  return first.join(' ');
}

interface AntigravityStepRow {
  idx: number;
  step_type?: number | null;
  status?: number | null;
  step_payload?: Uint8Array | string | null;
  metadata?: Uint8Array | string | null;
  error_details?: Uint8Array | string | null;
}

interface DecodedStep {
  idx: number;
  stepType: number | null;
  status: number | null;
  ts: number | null;
  endTs: number | null;
  usage: Tokens | null;
  call: { id?: string; name?: string; argsRaw?: string } | null;
  text: string;
  thinking: string;
  bodyBufs: (Buffer | undefined)[];
  error?: string;
}

// Decode a step row into a normalized step record.
function decodeStep(row: AntigravityStepRow): DecodedStep | null {
  let root: ProtoField[];
  try {
    root = fields(toBuffer(row.step_payload));
  } catch {
    return null;
  }
  const rootMap = new Map<number, ProtoField[]>();
  for (const x of root) {
    if (!rootMap.has(x.f)) rootMap.set(x.f, []);
    (rootMap.get(x.f) as ProtoField[]).push(x);
  }
  const stepType = rootMap.get(1)?.[0]?.v ?? row.step_type ?? null;
  const status = rootMap.get(4)?.[0]?.v ?? row.status ?? null;
  const env = rootMap.get(5)?.[0]?.b || null;
  const body = rootMap.get(19)?.[0]?.b || rootMap.get(20)?.[0]?.b || rootMap.get(114)?.[0]?.b || null;
  // tool/body payloads can sit on any root field > 5
  const bodyBufs = root.filter((x) => x.f > 5 && x.w === 2).map((x) => x.b);

  const rec: DecodedStep = { idx: row.idx, stepType, status, ts: null, endTs: null, usage: null, call: null, text: '', thinking: '', bodyBufs };
  if (env) {
    rec.ts = decodeTs(getField(env, 1));
    rec.endTs = decodeTs(getField(env, 8)) ?? decodeTs(getField(env, 7)) ?? rec.ts;
    const callBuf = getField(env, 4);
    if (callBuf) {
      const f1 = fields(callBuf);
      const g = (n: number): string => f1.find((x) => x.f === n && x.w === 2)?.b?.toString('utf8') || '';
      rec.call = { id: g(1), name: g(2), argsRaw: g(3) };
    }
    const usageBuf = getField(env, 9);
    if (usageBuf) {
      const u: Record<number, number> = {};
      for (const x of fields(usageBuf)) if (x.w === 0 && x.v != null) u[x.f] = x.v;
      rec.usage = {
        input: u[2] || 0,
        output: u[3] || 0,
        cache_read: u[5] || 0,
        cache_write: 0,
        reasoning: 0,
      };
    }
  }
  if (stepType === 14) {
    // user message: body = root.f19, text at f19.2
    rec.text = (getField(body || Buffer.alloc(0), 2) || Buffer.alloc(0)).toString('utf8');
  } else if (stepType === 15) {
    // model response: body.f20.{1: text, 3: thinking}
    rec.text = (getField(body || Buffer.alloc(0), 1) || Buffer.alloc(0)).toString('utf8');
    rec.thinking = (getField(body || Buffer.alloc(0), 3) || Buffer.alloc(0)).toString('utf8');
  } else if (stepType === 101) {
    const strs = collectStrings(body || Buffer.alloc(0));
    rec.text = strs.join('\n');
  } else if (rec.call) {
    // tool step: result text = longest printable string in the body subtree
    const strs = bodyBufs.flatMap((b) => collectStrings(b));
    rec.text = strs.sort((a, b) => b.length - a.length)[0] || '';
  }
  return rec;
}

// ---------------------------------------------------------------- conversation list

interface SummaryRow {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  step_count: number | null;
  last_modified_time: string | null;
  workspace_uris: string | null;
  agent_name: string | null;
  parent_conversation_id: string | null;
  nesting_depth: number | null;
}

function readSummaries(agDir: string): SummaryRow[] {
  const summariesDb = path.join(agDir, 'conversation_summaries.db');
  if (!fs.existsSync(summariesDb)) return [];
  try {
    const db = new DatabaseSync(summariesDb, { readOnly: true });
    const rows = db
      .prepare(
        'select conversation_id, title, preview, step_count, last_modified_time, workspace_uris, agent_name, parent_conversation_id, nesting_depth from conversation_summaries'
      )
      .all() as unknown as SummaryRow[];
    db.close();
    return rows;
  } catch {
    return [];
  }
}

interface UnindexedMeta {
  stepCount: number;
  workspace: string | null;
  cascadeId: string | null;
}

/** Minimal meta for a conversation db that has no row in conversation_summaries. */
function readUnindexedMeta(file: string): UnindexedMeta | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const tm = db.prepare('select cascade_id, trajectory_type, source from trajectory_meta').get() as
      | { cascade_id?: unknown }
      | undefined;
    const countRow = db.prepare('select count(*) c from steps').get() as { c?: unknown } | undefined;
    const stepCount = typeof countRow?.c === 'number' ? countRow.c : 0;
    let workspace: string | null = null;
    try {
      const b = db.prepare('select data from trajectory_metadata_blob limit 1').get() as { data?: unknown } | undefined;
      if (b?.data) {
        const m = toBuffer(b.data)
          .toString('utf8')
          .match(/file:\/\/([^\s"'<>]+)/);
        if (m) workspace = (m[1] as string).replace(/[\u0000-\u001f].*$/, '');
      }
    } catch {
      /* ignore */
    }
    const cascadeId = typeof tm?.cascade_id === 'string' ? tm.cascade_id : null;
    return { stepCount, workspace, cascadeId };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export interface AntigravityConversation {
  sessionId: string;
  title?: string | null;
  cwd?: string | null;
  models?: string[];
  lastModified?: number | null;
  agentName?: string;
  depth?: number;
  file?: string;
  parentId?: string;
}

export interface AntigravityFile {
  sessionId: string;
  file: string;
  root: string;
  project: string;
  cwd: string | null;
  mtimeMs: number;
  size: number;
  title: string;
  stepCount: number | null;
  agentName: string;
  parentId: string;
  depth: number;
  lastModified: number | null;
  unindexed?: boolean;
}

interface AntigravityListing {
  title: string;
  stepCount: number | null;
  agentName: string;
  parentId: string;
  depth: number;
  lastModified: number | null;
  unindexed?: boolean;
}

/**
 * List Antigravity conversations across one or more data roots
 * (e.g. ~/.gemini/antigravity and ~/.gemini/antigravity-cli).
 * Scans conversations/*.db directly as well, so conversations missing from
 * conversation_summaries.db are not dropped.
 */
export function listAntigravityFiles(roots: string | readonly (string | null | undefined)[] | null | undefined): AntigravityFile[] {
  const rawRoots: unknown[] = Array.isArray(roots) ? roots : roots ? [roots] : [];
  const dirs = rawRoots.filter((r): r is string => typeof r === 'string' && r.length > 0);
  const out: AntigravityFile[] = [];
  for (const agDir of dirs) {
    const convDir = path.join(agDir, 'conversations');
    let files: string[] = [];
    try {
      files = fs.readdirSync(convDir).filter((f) => f.endsWith('.db'));
    } catch {
      continue;
    }
    const summaries = new Map(readSummaries(agDir).map((r) => [r.conversation_id, r]));
    for (const f of files) {
      const id = f.slice(0, -3);
      const file = path.join(convDir, f);
      let st: fs.Stats | null = null;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (!st) continue;
      const r = summaries.get(id);
      let workspace: string | null = null;
      let listing: AntigravityListing;
      if (r) {
        try {
          const arr: unknown = JSON.parse(r.workspace_uris || '[]');
          if (Array.isArray(arr) && arr[0]) workspace = String(arr[0]).replace(/^file:\/\//, '');
        } catch {
          /* ignore */
        }
        listing = {
          title: r.title || r.preview || '',
          stepCount: r.step_count,
          agentName: r.agent_name || '',
          parentId: r.parent_conversation_id || '',
          depth: r.nesting_depth || 0,
          lastModified: r.last_modified_time ? Date.parse(r.last_modified_time.replace(' ', 'T')) || null : null,
        };
      } else {
        const meta = readUnindexedMeta(file);
        if (!meta || !meta.stepCount) continue; // empty / unreadable db
        workspace = meta.workspace || null;
        listing = { title: '', stepCount: meta.stepCount, agentName: '', parentId: '', depth: 0, lastModified: st.mtimeMs, unindexed: true };
      }
      out.push({
        sessionId: id,
        file,
        root: agDir,
        project: agDir,
        cwd: workspace,
        mtimeMs: st.mtimeMs,
        size: st.size,
        ...listing,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- session parse

function buildSession(conv: AntigravityConversation, { db }: { db: DatabaseSync }): Session {
  const rows = db
    .prepare('select idx, step_type, status, step_payload, metadata, error_details from steps order by idx')
    .all() as unknown as AntigravityStepRow[];
  const steps: DecodedStep[] = [];
  for (const r of rows) {
    const rec = decodeStep(r);
    if (!rec) continue;
    // error details?
    if (r.error_details) {
      const strs = collectStrings(toBuffer(r.error_details)).filter((s) => s.length > 2);
      if (strs.length) rec.error = strs.join(' ').slice(0, 500);
    }
    steps.push(rec);
  }

  const sessionId = conv.sessionId;
  const cwd = conv.cwd || null;
  const models = conv.models || [];

  // ---- turns: user messages (14) and notifications (101) start a turn
  const turns: Turn[] = [];
  const spans: Span[] = [];
  const errors: SessionError[] = [];
  const contentIndex: ContentItem[] = [];
  const llmSpans: Span[] = [];
  let curTurn = -1;

  const startTurn = (rec: { ts: number | null; text?: string }, kind: TurnKind): void => {
    const startTs = rec.ts ?? 0;
    const turn: Turn = {
      id: `turn-${turns.length}`,
      index: turns.length,
      promptId: null,
      kind,
      prompt: truncate(rec.text || '', 20000),
      promptLength: (rec.text || '').length,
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
      label: truncate((rec.text || '').replace(/\s+/g, ' ').trim(), 120) || `Turn ${turns.length}`,
      startTs,
      endTs: startTs,
      durationMs: 0,
      depth: 0,
      turnIndex: turn.index,
      detail: { prompt: truncate(rec.text || '', 20000), promptLength: (rec.text || '').length, promptId: null, kind },
    });
    contentIndex.push({
      spanId: turn.id,
      category: kind === 'user' ? 'user' : 'attachment',
      subcategory: kind === 'user' ? null : 'notification',
      chars: (rec.text || '').length,
      ts: startTs,
      label: truncate((rec.text || '').replace(/\s+/g, ' ').trim(), 80),
    });
    curTurn = turn.index;
  };

  let lastLlmSpan: Span | null = null;
  for (const rec of steps) {
    if (rec.stepType === 14) {
      startTurn(rec, 'user');
      continue;
    }
    if (rec.stepType === 101) {
      startTurn(rec, 'background');
      continue;
    }
    if (curTurn < 0) {
      // orphan step before any user message — open an implicit turn
      startTurn({ ts: rec.ts, text: '' }, 'background');
    }
    if (rec.stepType === 15) {
      const spanId = `llm-${rec.idx}`;
      const startTs = rec.ts ?? 0;
      const endTs = Math.max(rec.endTs ?? startTs, startTs);
      const tokens = rec.usage || zeroTokens();
      const thinkingChars = (rec.thinking || '').length;
      const textChars = (rec.text || '').length;
      const span: Span = {
        id: spanId,
        parentId: `turn-${curTurn}`,
        kind: 'llm',
        name: models[0] || 'llm_request',
        label: models[0] || 'unknown model',
        startTs,
        endTs,
        durationMs: Math.max(0, endTs - startTs),
        depth: 1,
        turnIndex: curTurn,
        tokens,
        detail: {
          model: models[0] || null,
          requestId: null,
          querySource: null,
          stopReason: null,
          effort: null,
          durationMs: Math.max(0, endTs - startTs),
          tokens,
          promptSize: tokens.input + tokens.cache_read + tokens.cache_write,
          thinkingMs: 0,
          thinking: truncate(rec.thinking || '', 3000),
          texts: truncate(rec.text || '', 3000),
          toolUses: 0,
          toolUseIds: [],
          inputTail: null,
          maxTokens: null,
          betas: [],
          thinkingChars,
          textChars,
          toolUseChars: 0,
        },
      };
      spans.push(span);
      llmSpans.push(span);
      lastLlmSpan = span;
      const t = turns[curTurn];
      t.llmCount++;
      addTokens(t.tokens, tokens);
      if (thinkingChars) contentIndex.push({ spanId, category: 'thinking', subcategory: null, chars: thinkingChars, ts: startTs, label: 'thinking' });
      if (textChars) contentIndex.push({ spanId, category: 'text', subcategory: null, chars: textChars, ts: startTs, label: 'assistant text' });
      continue;
    }
    if (rec.call) {
      // tool step
      const callId = rec.call.id || `idx-${rec.idx}`;
      const spanId = `tool-${callId}`;
      const startTs = rec.ts ?? 0;
      const endTs = Math.max(rec.endTs ?? startTs, startTs);
      let args: unknown = {};
      try {
        args = JSON.parse(rec.call.argsRaw || '{}');
      } catch {
        args = { raw: rec.call.argsRaw };
      }
      const argsText = typeof rec.call.argsRaw === 'string' ? rec.call.argsRaw : JSON.stringify(args);
      const toolName = normalizeToolName(rec.call.name);
      const category = classifyStepTool(toolName);
      const summary = summarizeArgs(args);
      const output = rec.text || '';
      spans.push({
        id: spanId,
        parentId: `turn-${curTurn}`,
        kind: 'tool',
        toolName,
        toolCategory: category,
        name: toolName,
        label: `${toolName}${summary ? ` · ${truncate(summary, 80)}` : ''}`,
        startTs,
        endTs,
        durationMs: Math.max(0, endTs - startTs),
        depth: 1,
        turnIndex: curTurn,
        isError: false,
        detail: {
          toolName,
          category,
          toolUseId: callId,
          durationMs: Math.max(0, endTs - startTs),
          pending: false,
          input: summary,
          inputFull: truncate(argsText, 8000),
          output: truncate(output, 6000),
          stderr: '',
          isError: false,
          permissionDecision: null,
          inputChars: argsText.length,
          outputChars: output.length,
        },
      });
      const t = turns[curTurn];
      t.toolCount++;
      contentIndex.push({ spanId, category: 'tool_result', subcategory: category, chars: output.length, ts: endTs, label: `${toolName}${summary ? ` · ${truncate(summary, 60)}` : ''}` });
      contentIndex.push({ spanId, category: 'tool_use', subcategory: null, chars: argsText.length, ts: startTs, label: `${toolName} args` });
      if (lastLlmSpan) {
        const detail: SpanDetail = lastLlmSpan.detail || {};
        detail.toolUses = (detail.toolUses ?? 0) + 1;
        detail.toolUseIds = [...(detail.toolUseIds ?? []), callId];
        detail.toolUseChars = (detail.toolUseChars ?? 0) + argsText.length;
      }
      if (rec.error) {
        errors.push({
          errorId: `err-${callId}`,
          type: 'tool_error',
          spanId,
          turnIndex: curTurn,
          ts: endTs,
          toolUseId: callId,
          toolName,
          message: rec.error,
        });
        t.errors++;
      }
    }
  }

  // ---- turn durations
  for (const t of turns) {
    let end = t.endTs || t.startTs;
    for (const s of spans) if (s.turnIndex === t.index && s.endTs > end) end = s.endTs;
    t.endTs = end;
    t.durationMs = Math.max(0, end - t.startTs);
  }
  for (const s of spans) {
    if (s.kind === 'turn') {
      s.endTs = turns[s.turnIndex as number]?.endTs ?? s.endTs;
      s.durationMs = 0;
    }
  }

  const tokens = sumTokens(llmSpans.map((s) => s.tokens));
  const startTs = turns.length ? Math.min(...turns.map((t) => t.startTs)) : steps.length ? steps[0]?.ts || 0 : conv.lastModified || 0;
  const endTs = Math.max(...turns.map((t) => t.endTs), ...spans.map((s) => s.endTs || 0), startTs);
  const title = conv.title || truncate((turns.find((t) => t.kind === 'user')?.prompt || sessionId).replace(/\s+/g, ' ').trim(), 60);

  const session: SessionDraft = {
    sessionId,
    title,
    project: cwd,
    cwd,
    version: 'antigravity',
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
      skillCalls: 0,
      allCalls: 0,
      subagents: 0,
      errors: errors.length,
      toolErrors: spans.filter((s) => s.kind === 'tool' && s.isError).length,
    },
    turns,
    spans,
    errors,
    subagents: [],
    contextShape: null as ContextShape | null,
    contentIndex,
    source: 'antigravity',
  };
  const finalized = applyCallStats(session);
  syncTurnCallCounts(finalized);
  return finalized;
}

function readModelsFromDb(db: DatabaseSync): string[] {
  const models: string[] = [];
  try {
    const rows = db.prepare('select data from gen_metadata').all() as unknown as { data?: unknown }[];
    for (const r of rows) {
      const f1 = getField(toBuffer(r.data), 1);
      const m = f1 ? getField(f1, 19)?.toString('utf8') : null;
      if (m && !models.includes(m)) models.push(m);
    }
  } catch {
    /* ignore */
  }
  return models;
}

/** Parse one Antigravity conversation (and its child conversations as subagents). */
export function parseAntigravityConversation(
  file: string,
  { conv, children = [] }: { conv: AntigravityConversation; children?: AntigravityConversation[] }
): Session {
  const db = new DatabaseSync(file, { readOnly: true });
  let session: Session;
  try {
    const models = readModelsFromDb(db);
    const meta: AntigravityConversation = { ...conv, models };
    session = buildSession(meta, { db });
  } finally {
    db.close();
  }
  if (!children.length) return session;

  for (const child of children) {
    const childFile = child.file;
    if (!childFile) continue;
    let cdb: DatabaseSync | undefined;
    let cs: Session | undefined;
    try {
      cdb = new DatabaseSync(childFile, { readOnly: true });
      cs = buildSession({ ...child, models: readModelsFromDb(cdb) }, { db: cdb });
    } catch {
      continue;
    } finally {
      cdb?.close();
    }
    if (!cs) continue;
    const agentSpanId = `agent-${cs.sessionId}`;
    let parentTurnIndex: number | null = null;
    let parentSpanId: string | null = null;
    for (const t of session.turns) {
      if (cs.startTs >= t.startTs) {
        parentTurnIndex = t.index;
        parentSpanId = t.id;
      }
    }
    const name = child.agentName || cs.title || 'subagent';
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
        agentType: 'subagent',
        name,
        description: cs.title,
        model: cs.models[0] || null,
        spawnDepth: child.depth || 1,
        requestShape: null,
        llmCalls: cs.stats.llmCalls,
        toolCalls: cs.stats.toolCalls,
        tokens: cs.tokens,
        finished: true,
        transcript: path.basename(childFile),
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
      agentType: 'subagent',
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
  return session;
}
