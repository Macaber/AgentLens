// Parse Claude Code local transcripts (~/.claude/projects/<project>/<sessionId>.jsonl)
// into the AgentLens normalized model (docs/AgentLens-开发方案.md §3).
// No external dependencies.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeToolName, computeCallStats, applyCallStats, syncTurnCallCounts } from '../public/call-stats.ts';
import type {
  ContentItem,
  ContextShape,
  Cost,
  CostModel,
  InputTail,
  InputTailBlock,
  InputTailMessage,
  PermissionDecision,
  Session,
  SessionDraft,
  SessionError,
  SessionSummary,
  Span,
  SubagentInfo,
  Tokens,
  ToolCategory,
  TraceBundle,
  TraceBundleError,
  TraceBundleSpan,
  TraceBundleTurn,
  TraceBundleTrace,
  Turn,
  TurnKind,
} from '../public/types.ts';

const sha256 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
const sha256digest = (s: string): string => `sha256:${sha256(s)}`;
const hex32 = (s: string): string => sha256(s).slice(0, 32);
const hex16 = (s: string): string => sha256(s).slice(0, 16);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

interface WireUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens_details?: { thinking_tokens?: number };
}

interface WireContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  [key: string]: unknown;
}

interface WireMessage {
  id?: string;
  role?: string;
  model?: string;
  usage?: WireUsage;
  stop_reason?: string | null;
  content?: string | WireContentBlock[] | null;
}

interface ApiRequestParams {
  model?: string;
  max_tokens?: number;
  betas?: string[];
  thinking?: unknown;
  output_config?: { effort?: string | null };
}

interface AttachmentInfo {
  type?: string;
  files?: unknown[];
  [key: string]: unknown;
}

interface ApiRequestShape {
  system?: { text?: string }[];
  tools?: { name?: string; description?: string; [key: string]: unknown }[];
}

interface RawModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
}

interface CompactionMeta {
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  [key: string]: unknown;
}

interface TranscriptEntry {
  type?: string;
  timestamp?: string;
  uuid?: string;
  requestRef?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  agentId?: string;
  toolUseId?: string;
  thinkingDurationMs?: number;
  promptId?: string;
  effort?: string;
  durationMs?: number;
  messageCount?: number;
  subtype?: string;
  compactMetadata?: CompactionMeta;
  toolUseResult?: { stdout?: string; stderr?: string; [key: string]: unknown } | null;
  permissionDecision?: PermissionDecision | null;
  attachment?: AttachmentInfo;
  cwd?: string;
  version?: string;
  gitBranch?: string;
  aiTitle?: string;
  lastPrompt?: string;
  id?: string;
  params?: ApiRequestParams;
  querySource?: string;
  tail?: string[];
  hash?: string;
  message?: WireMessage;
  shape?: ApiRequestShape;
  shapeHash?: string | null;
  totalCostUSD?: number;
  hasUnknownModelCost?: boolean;
  modelUsage?: Record<string, RawModelUsage>;
  totalAPIDuration?: number;
  totalToolDuration?: number;
  [key: string]: unknown;
}

export function readJsonl(file: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as TranscriptEntry);
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

function extractUsage(u: WireUsage | null | undefined): Tokens | null {
  if (!u) return null;
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cache_read: u.cache_read_input_tokens ?? 0,
    cache_write: u.cache_creation_input_tokens ?? 0,
    reasoning: u.output_tokens_details?.thinking_tokens ?? 0,
  };
}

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

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: unknown) => {
        if (typeof b === 'string') return b;
        if (!b || typeof b !== 'object') return '';
        const block = b as WireContentBlock;
        if (block.type === 'text') return typeof block.text === 'string' ? block.text : '';
        if (block.type === 'image') return '[image]';
        if (block.type === 'document') return '[document]';
        if (block.type === 'tool_result') return flattenContent(block.content);
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return content == null ? '' : String(content);
}

function classifyTool(name: string): { category: ToolCategory; retrieval: boolean } {
  switch (name) {
    case 'Read':
    case 'NotebookRead':
      return { category: 'file_read', retrieval: true };
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { category: 'file_edit', retrieval: false };
    case 'Bash':
    case 'BashOutput':
    case 'KillShell':
      return { category: 'shell', retrieval: false };
    case 'Grep':
    case 'Glob':
    case 'LS':
      return { category: 'search', retrieval: true };
    case 'WebFetch':
    case 'WebSearch':
      return { category: 'web', retrieval: true };
    case 'Agent':
    case 'Task':
      return { category: 'agent', retrieval: false };
    case 'Skill':
      return { category: 'skill', retrieval: false };
    default:
      return { category: /^mcp__/.test(name) ? 'mcp' : 'other', retrieval: false };
  }
}

const truncate = (s: unknown, n = 4000): string => {
  if (typeof s !== 'string') return '';
  return s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars]` : s;
};

function promptKind(text: string): TurnKind | null {
  if (!text) return null;
  const t = text.trimStart();
  if (t.startsWith('<local-command-caveat>') || t.startsWith('<system-reminder>')) return null;
  if (t.startsWith('<task-notification>')) return 'background';
  if (t.startsWith('<command-name>')) return 'command';
  if (t.startsWith('<local-command-stdout>')) return 'system';
  return 'user';
}

const INPUT_PREVIEW = 800;
const INPUT_MAX_MESSAGES = 8;

/** Compact one api-request-blob message (wire content) for the detail panel. */
function summarizeBlobMessage(msg: unknown): InputTailMessage {
  const m: JsonRecord = isRecord(msg) ? msg : {};
  const content = m.content;
  const parts: unknown[] = Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }];
  const blocks: InputTailBlock[] = [];
  for (const b of parts) {
    if (!b || typeof b !== 'object') continue;
    const blk = b as WireContentBlock;
    if (blk.type === 'text') {
      const s = typeof blk.text === 'string' ? blk.text : '';
      blocks.push({ type: 'text', chars: s.length, preview: s.slice(0, INPUT_PREVIEW) });
    } else if (blk.type === 'thinking') {
      const s = typeof blk.thinking === 'string' ? blk.thinking : '';
      blocks.push({ type: 'thinking', chars: s.length, preview: s.slice(0, INPUT_PREVIEW) });
    } else if (blk.type === 'tool_use') {
      const s = JSON.stringify(blk.input ?? {});
      blocks.push({
        type: 'tool_use',
        name: typeof blk.name === 'string' && blk.name ? blk.name : '?',
        chars: s.length,
        preview: s.slice(0, INPUT_PREVIEW),
      });
    } else if (blk.type === 'tool_result') {
      const s = flattenContent(blk.content);
      blocks.push({ type: 'tool_result', chars: s.length, preview: s.slice(0, INPUT_PREVIEW), isError: !!blk.is_error });
    } else {
      const s = JSON.stringify(blk) ?? '';
      blocks.push({
        type: typeof blk.type === 'string' && blk.type ? blk.type : 'other',
        chars: s.length,
        preview: s.slice(0, INPUT_PREVIEW),
      });
    }
  }
  return {
    role: typeof m.role === 'string' && m.role ? m.role : '?',
    chars: blocks.reduce((a, b) => a + b.chars, 0),
    blocks,
  };
}

/** Resolve the messages a request added (api-request.tail -> api-request-blob). */
function summarizeInputTail(hashes: string[] | undefined, blobs: Map<string, unknown>): InputTail {
  const list = Array.isArray(hashes) ? hashes : [];
  let missing = 0;
  const messages: InputTailMessage[] = [];
  for (const h of list) {
    const msg = blobs.get(h);
    if (!msg) {
      missing++;
      continue;
    }
    messages.push(summarizeBlobMessage(msg));
  }
  return {
    total: list.length,
    missing,
    messages: messages.slice(-INPUT_MAX_MESSAGES),
  };
}

interface ApiRequestInfo {
  ts: number | null;
  model: string | null;
  querySource: string | null;
  maxTokens: number | null;
  betas: string[];
  thinking: unknown;
  effort: string | null;
}

interface ToolResultInfo {
  ts: number | null;
  is_error: boolean;
  content: string;
  toolUseResult: TranscriptEntry['toolUseResult'];
  permissionDecision: PermissionDecision | null;
}

interface LlmAccumulator {
  key: string | undefined;
  requestId: string | undefined;
  startTs: number | null;
  endTs: number | null;
  model: string | null;
  querySource: string | null;
  usage: Tokens | null;
  stopReason: string | null;
  thinking: string[];
  texts: string[];
  toolUseIds: string[];
  thinkingMs: number;
  thinkingChars: number;
  textChars: number;
  toolUseChars: number;
  effort: string | null;
  maxTokens: number | null;
  betas: string[];
  paramsModel: string | null;
}

export interface ParsedLlmCall extends Omit<LlmAccumulator, 'startTs' | 'endTs' | 'usage'> {
  startTs: number;
  endTs: number;
  durationMs: number;
  tokens: Tokens;
  inputTail: InputTail;
}

interface RawToolUse {
  id: string;
  name: string;
  input: unknown;
  ts: number | null;
  requestKey: string | undefined;
}

export interface ParsedToolCall {
  id: string;
  name: string;
  category: ToolCategory;
  retrieval: boolean;
  startTs: number;
  endTs: number;
  durationMs: number;
  pending: boolean;
  input: string;
  inputFull: string;
  isError: boolean;
  outputChars: number;
  inputChars: number;
  output: string;
  stderr: string;
  permissionDecision: PermissionDecision | null;
  requestKey: string | undefined;
}

export interface ParsedPrompt {
  uuid: string | undefined;
  promptId: string | null;
  ts: number | null;
  kind: TurnKind;
  text: string;
  textLength: number;
  isSidechain: boolean;
  agentId: string | null;
}

export interface ParsedTurnDuration {
  ts: number | null;
  durationMs: number;
  messageCount: number | undefined;
}

export interface ParsedCompact {
  ts: number | null;
  meta: CompactionMeta;
}

export interface ParsedAttachment {
  ts: number | null;
  type: string;
  chars: number;
  label: string;
}

export interface ParsedEntries {
  llmCalls: ParsedLlmCall[];
  toolCalls: ParsedToolCall[];
  prompts: ParsedPrompt[];
  turnDurations: ParsedTurnDuration[];
  compacts: ParsedCompact[];
  attachments: ParsedAttachment[];
  costState: TranscriptEntry | null;
  models: string[];
  firstTs: number | null;
  lastTs: number | null;
}

/**
 * Parse one transcript (main session or subagent sidechain) into normalized pieces.
 */
export function parseEntries(entries: TranscriptEntry[]): ParsedEntries {
  const apiReq = new Map<string | undefined, ApiRequestInfo>(); // id -> {ts, model, querySource}
  const callStarted = new Map<string, number | null>(); // toolUseId -> ts
  const toolResults = new Map<string, ToolResultInfo>(); // toolUseId -> {ts, is_error, content, toolUseResult}
  const llmByReq = new Map<string | undefined, LlmAccumulator>(); // key -> llm call
  const toolUses: RawToolUse[] = [];
  const prompts: ParsedPrompt[] = [];
  const turnDurations: ParsedTurnDuration[] = [];
  const compacts: ParsedCompact[] = [];
  const attachments: ParsedAttachment[] = [];
  const blobMsgs = new Map<string, unknown>(); // blob hash -> message (wire content of one request message)
  const requestTails = new Map<string | undefined, string[]>(); // api-request id -> tail hashes (messages added for that request)
  let costState: TranscriptEntry | null = null;
  const models = new Set<string>();
  let firstTs = Infinity;
  let lastTs = -Infinity;

  const touch = (ts: number | null): void => {
    if (typeof ts === 'number' && !Number.isNaN(ts)) {
      if (ts < firstTs) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
    }
  };

  for (const d of entries) {
    const ts = d.timestamp ? Date.parse(d.timestamp) : null;
    touch(ts);
    switch (d.type) {
      case 'api-request': {
        apiReq.set(d.id, {
          ts,
          model: d.params?.model || null,
          querySource: d.querySource || null,
          maxTokens: d.params?.max_tokens ?? null,
          betas: Array.isArray(d.params?.betas) ? d.params.betas : [],
          thinking: d.params?.thinking ?? null,
          effort: d.params?.output_config?.effort ?? null,
        });
        requestTails.set(d.id, Array.isArray(d.tail) ? d.tail : []);
        break;
      }
      case 'api-request-blob': {
        if (d.hash && d.message) blobMsgs.set(d.hash, d.message);
        break;
      }
      case 'call-started': {
        if (d.toolUseId) callStarted.set(d.toolUseId, ts);
        break;
      }
      case 'cost-state': {
        costState = d;
        break;
      }
      case 'attachment': {
        if (d.attachment) {
          const a = d.attachment;
          attachments.push({
            ts,
            type: a.type || 'attachment',
            chars: JSON.stringify(a).length,
            label: a.type === 'instructions' ? `instructions · ${(a.files || []).length} files` : a.type || 'attachment',
          });
        }
        break;
      }
      case 'system': {
        if (d.subtype === 'turn_duration') turnDurations.push({ ts, durationMs: d.durationMs ?? 0, messageCount: d.messageCount });
        if (d.subtype === 'compact_boundary') compacts.push({ ts, meta: d.compactMetadata || {} });
        break;
      }
      case 'assistant': {
        const m = d.message;
        if (!m || typeof m !== 'object') break;
        const key = d.requestRef || m.id || d.uuid;
        let llm = llmByReq.get(key);
        if (!llm) {
          llm = {
            key,
            requestId: key,
            startTs: apiReq.get(key)?.ts ?? ts,
            endTs: ts,
            model: m.model || apiReq.get(key)?.model || null,
            querySource: apiReq.get(key)?.querySource ?? null,
            usage: null,
            stopReason: m.stop_reason ?? null,
            thinking: [],
            texts: [],
            toolUseIds: [],
            thinkingMs: 0,
            thinkingChars: 0,
            textChars: 0,
            toolUseChars: 0,
            effort: d.effort ?? apiReq.get(key)?.effort ?? null,
            maxTokens: apiReq.get(key)?.maxTokens ?? null,
            betas: apiReq.get(key)?.betas ?? [],
            paramsModel: apiReq.get(key)?.model ?? null,
          };
          llmByReq.set(key, llm);
        }
        if (typeof ts === 'number') {
          if (llm.startTs === null || ts < llm.startTs) llm.startTs = ts;
          if (llm.endTs === null || ts > llm.endTs) llm.endTs = ts;
        }
        if (!llm.usage) llm.usage = extractUsage(m.usage);
        if (m.model) {
          llm.model = m.model;
          models.add(m.model);
        }
        if (m.stop_reason) llm.stopReason = m.stop_reason;
        if (d.thinkingDurationMs) llm.thinkingMs += d.thinkingDurationMs;
        const content: WireContentBlock[] = Array.isArray(m.content) ? m.content : [];
        for (const b of content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'thinking' && b.thinking) {
            llm.thinking.push(b.thinking);
            llm.thinkingChars += b.thinking.length;
          }
          if (b.type === 'text' && b.text) {
            llm.texts.push(b.text);
            llm.textChars += b.text.length;
          }
          if (b.type === 'tool_use' && b.id) {
            llm.toolUseIds.push(b.id);
            llm.toolUseChars += JSON.stringify(b.input ?? {}).length;
            toolUses.push({ id: b.id, name: normalizeToolName(b.name), input: b.input ?? {}, ts, requestKey: key });
          }
        }
        break;
      }
      case 'user': {
        const m = d.message;
        if (!m || typeof m !== 'object') break;
        const content = m.content;
        if (Array.isArray(content)) {
          let hasToolResult = false;
          for (const b of content) {
            if (b && typeof b === 'object' && b.type === 'tool_result') {
              hasToolResult = true;
              if (b.tool_use_id) {
                toolResults.set(b.tool_use_id, {
                  ts,
                  is_error: !!b.is_error,
                  content: flattenContent(b.content),
                  toolUseResult: d.toolUseResult ?? null,
                  permissionDecision: d.permissionDecision ?? null,
                });
              }
            }
          }
          if (hasToolResult) break;
        }
        if (d.isMeta) break;
        const text = flattenContent(content);
        const kind = promptKind(text);
        if (!kind) break;
        prompts.push({
          uuid: d.uuid,
          promptId: d.promptId ?? null,
          ts,
          kind,
          text: truncate(text, 20000),
          textLength: text.length,
          isSidechain: !!d.isSidechain,
          agentId: d.agentId ?? null,
        });
        break;
      }
      default:
        break;
    }
  }

  // LLM calls
  const llmCalls = [...llmByReq.values()]
    .map((l): ParsedLlmCall => {
      const startTs = l.startTs ?? l.endTs ?? 0;
      const endTs = l.endTs ?? startTs;
      return {
        ...l,
        startTs,
        endTs,
        durationMs: Math.max(0, endTs - startTs),
        tokens: l.usage || zeroTokens(),
        inputTail: summarizeInputTail(requestTails.get(l.key), blobMsgs),
      };
    })
    .filter((l) => l.endTs > 0);

  // Tool calls
  const toolCalls = toolUses.map((t): ParsedToolCall => {
    const res = toolResults.get(t.id);
    const startTs = callStarted.get(t.id) ?? t.ts ?? 0;
    const endTs = res?.ts ?? null;
    const { category, retrieval } = classifyTool(t.name);
    const input: Record<string, unknown> = t.input && typeof t.input === 'object' ? (t.input as Record<string, unknown>) : {};
    const output = res?.toolUseResult?.stdout || res?.content || '';
    const stderr = res?.toolUseResult?.stderr || '';
    const outputChars = res ? flattenContent(res.content).length : 0;
    const inputChars = JSON.stringify(input).length;
    return {
      id: t.id,
      name: t.name,
      category,
      retrieval,
      startTs,
      endTs: endTs ?? startTs,
      durationMs: endTs ? Math.max(0, endTs - startTs) : 0,
      pending: !endTs,
      input: summarizeInput(t.name, input),
      inputFull: truncate(JSON.stringify(input, null, 2), 8000),
      isError: !!res?.is_error,
      outputChars,
      inputChars,
      output: truncate(output, 6000),
      stderr: truncate(stderr, 2000),
      permissionDecision: res?.permissionDecision ?? null,
      requestKey: t.requestKey,
    };
  });

  return {
    llmCalls,
    toolCalls,
    prompts,
    turnDurations,
    compacts,
    attachments,
    costState,
    models: [...models],
    firstTs: firstTs === Infinity ? null : firstTs,
    lastTs: lastTs === -Infinity ? null : lastTs,
  };
}

function summarizeInput(name: string, input: Record<string, unknown>): string {
  if (name === 'Bash') {
    return input.command ? truncate(String(input.command), 300) : '';
  }
  if (name === 'Read' || name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
    return input.file_path ? String(input.file_path) : '';
  }
  if (name === 'Grep' || name === 'Glob') {
    return [input.pattern, input.path].filter(Boolean).join('  ·  ');
  }
  if (name === 'WebFetch' || name === 'WebSearch') {
    return String(input.url || input.query || '');
  }
  if (name === 'Agent' || name === 'Task') {
    return String(input.description || input.subagent_type || truncate(String(input.prompt || ''), 120));
  }
  if (name === 'Skill') return String(input.skill || '');
  const first = Object.entries(input)
    .slice(0, 2)
    .map(([k, v]) => `${k}=${truncate(typeof v === 'string' ? v : JSON.stringify(v), 80)}`);
  return first.join(' ');
}

/**
 * Parse a full session (main transcript + subagent sidechains).
 */
export function parseSessionFile(file: string, { projectDir }: { projectDir?: string } = {}): Session {
  const sessionId = path.basename(file, '.jsonl');
  const entries = readJsonl(file);
  const main = parseEntries(entries);
  const dir = projectDir || path.dirname(file);

  // session metadata
  const meta = extractSessionMeta(entries, sessionId, dir);

  // spans: turns + llm + tool
  const spans: Span[] = [];
  const turns: Turn[] = [];
  const errors: SessionError[] = [];

  const prompts = main.prompts.slice().sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));

  // Assign llm/tool events to turns by timestamp
  const turnBounds = prompts.map((p, i) => ({
    index: i,
    start: p.ts ?? 0,
    end: prompts[i + 1]?.ts ?? Infinity,
  }));

  const findTurn = (ts: number): number => {
    let found = -1;
    for (const b of turnBounds) {
      if (ts >= b.start) found = b.index;
    }
    return found;
  };

  // turn spans
  for (let i = 0; i < prompts.length; i++) {
    const p = prompts[i];
    const spanId = `turn-${i}`;
    const turn: Turn = {
      id: spanId,
      index: i,
      promptId: p.promptId,
      kind: p.kind,
      prompt: p.text,
      promptLength: p.textLength,
      startTs: p.ts ?? 0,
      endTs: p.ts ?? 0,
      durationMs: 0,
      llmCount: 0,
      toolCount: 0,
      skillCount: 0,
      tokens: zeroTokens(),
      errors: 0,
    };
    turns.push(turn);
    spans.push({
      id: spanId,
      parentId: null,
      kind: 'turn',
      name:
        p.kind === 'user'
          ? 'Turn'
          : p.kind === 'background'
            ? 'Background notification'
            : p.kind === 'command'
              ? 'Slash command'
              : 'System',
      label:
        p.kind === 'command'
          ? (p.text.match(/<command-name>([^<]*)<\/command-name>/)?.[1] || 'command').trim()
          : truncate(p.text.replace(/\s+/g, ' ').trim(), 120),
      startTs: turn.startTs,
      endTs: turn.endTs,
      durationMs: 0,
      depth: 0,
      turnIndex: i,
      detail: { prompt: p.text, promptLength: p.textLength, promptId: p.promptId, kind: p.kind },
      turnRef: turn,
    });
  }

  // llm spans
  for (const l of main.llmCalls) {
    const ti = findTurn(l.startTs);
    const spanId = `llm-${l.key}`;
    const parentId = ti >= 0 ? `turn-${ti}` : null;
    const tokens = l.tokens;
    const promptSize = tokens.input + tokens.cache_read + tokens.cache_write;
    spans.push({
      id: spanId,
      parentId,
      kind: 'llm',
      name: l.model || 'llm_request',
      label: `${l.model || 'unknown model'}`,
      startTs: l.startTs,
      endTs: l.endTs,
      durationMs: l.durationMs,
      depth: 1,
      turnIndex: ti >= 0 ? ti : null,
      tokens,
      detail: {
        model: l.model,
        requestId: l.requestId,
        querySource: l.querySource,
        stopReason: l.stopReason,
        effort: l.effort,
        durationMs: l.durationMs,
        tokens,
        promptSize,
        thinkingMs: l.thinkingMs,
        thinking: truncate(l.thinking.join('\n\n'), 3000),
        texts: truncate(l.texts.join('\n\n'), 3000),
        toolUses: l.toolUseIds.length,
        toolUseIds: l.toolUseIds,
        inputTail: l.inputTail || null,
        maxTokens: l.maxTokens,
        betas: l.betas,
        thinkingChars: l.thinkingChars,
        textChars: l.textChars,
        toolUseChars: l.toolUseChars,
      },
    });
    if (ti >= 0) {
      const t = turns[ti];
      t.llmCount++;
      addTokens(t.tokens, tokens);
    }
  }

  // tool spans
  for (const c of main.toolCalls) {
    const ti = findTurn(c.startTs);
    const parentId = ti >= 0 ? `turn-${ti}` : null;
    const spanId = `tool-${c.id}`;
    spans.push({
      id: spanId,
      parentId,
      kind: 'tool',
      toolName: c.name,
      toolCategory: c.category,
      name: c.name,
      label: `${c.name}${c.input ? ` · ${truncate(c.input, 80)}` : ''}`,
      startTs: c.startTs,
      endTs: c.endTs,
      durationMs: c.durationMs,
      depth: 1,
      turnIndex: ti >= 0 ? ti : null,
      isError: c.isError,
      detail: {
        toolName: c.name,
        category: c.category,
        toolUseId: c.id,
        durationMs: c.durationMs,
        pending: c.pending,
        input: c.input,
        inputFull: c.inputFull,
        output: c.output,
        stderr: c.stderr,
        isError: c.isError,
        permissionDecision: c.permissionDecision,
        inputChars: c.inputChars,
        outputChars: c.outputChars,
      },
    });
    if (ti >= 0) {
      const t = turns[ti];
      t.toolCount++;
      if (c.isError) t.errors++;
    }
    if (c.isError) {
      errors.push({
        errorId: `err-${c.id}`,
        type: 'tool_error',
        spanId,
        turnIndex: ti >= 0 ? ti : null,
        ts: c.endTs,
        toolUseId: c.id,
        toolName: c.name,
        message: truncate(c.output || c.stderr || 'tool error', 500),
      });
    }
  }

  // compactions
  for (const c of main.compacts) {
    const ti = findTurn(c.ts ?? 0);
    spans.push({
      id: `compact-${c.ts}`,
      parentId: ti >= 0 ? `turn-${ti}` : null,
      kind: 'compact',
      name: 'Context compaction',
      label: `compaction ${c.meta.trigger || ''} ${c.meta.preTokens ?? ''}→${c.meta.postTokens ?? ''}`,
      startTs: c.ts ?? 0,
      endTs: c.ts ?? 0,
      durationMs: c.meta.durationMs ?? 0,
      depth: 1,
      turnIndex: ti >= 0 ? ti : null,
      detail: { ...c.meta },
    });
  }

  // subagents
  const subContent: ContentItem[] = [];
  const subagents = loadSubagents(dir, sessionId, spans, turns, main, errors, subContent);

  // turn ends: max(end of children, turn_duration entries) — computed after subagents are attached
  const turnDurationByEnd = main.turnDurations.slice().sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  for (const t of turns) {
    const next = turns[t.index + 1]?.startTs ?? Infinity;
    let end = t.startTs;
    for (const s of spans) {
      if (s.parentId === t.id || s.turnIndex === t.index) {
        if (s.endTs > end) end = s.endTs;
        if (s.startTs > end) end = s.startTs;
      }
    }
    for (const td of turnDurationByEnd) {
      if (td.ts != null && td.ts >= t.startTs && td.ts < next) {
        end = Math.max(end, td.ts);
      }
    }
    const span = spans.find((s) => s.id === t.id);
    t.endTs = end;
    t.durationMs = Math.max(0, end - t.startTs);
    if (!span) continue;
    span.endTs = end;
    span.durationMs = t.durationMs;
  }

  // recompute per-turn counts/tokens from all spans (main + subagent)
  for (const t of turns) {
    t.llmCount = 0;
    t.toolCount = 0;
    t.errors = 0;
    t.tokens = zeroTokens();
  }
  for (const s of spans) {
    if (s.turnIndex == null) continue;
    const t = turns[s.turnIndex];
    if (!t) continue;
    if (s.kind === 'llm') {
      t.llmCount++;
      addTokens(t.tokens, s.tokens);
    } else if (s.kind === 'tool') {
      t.toolCount++;
      if (s.isError) t.errors++;
    }
  }

  // session bounds
  let startTs = main.firstTs ?? 0;
  let endTs = main.lastTs ?? 0;
  for (const s of spans) {
    if (s.startTs && (startTs === 0 || s.startTs < startTs)) startTs = s.startTs;
    if (s.endTs > endTs) endTs = s.endTs;
  }
  if (!startTs) startTs = endTs;

  // tokens/cost totals
  const tokens = sumTokens(spans.filter((s) => s.kind === 'llm').map((s) => s.tokens));
  const cost = extractCost(main.costState);

  // depth
  const byId = new Map(spans.map((s) => [s.id, s]));
  const depthOf = (s: Span): number => {
    let d = 0;
    let cur: Span | undefined = s;
    const seen = new Set<string>();
    while (cur && cur.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      cur = byId.get(cur.parentId);
      d++;
    }
    return d;
  };
  for (const s of spans) s.depth = depthOf(s);


  // ---- context shape (system prompt + tools) ----
  const shapeEntry = entries.find((d) => d.type === 'api-request-shape' && d.shape);
  let contextShape: ContextShape | null = null;
  if (shapeEntry && shapeEntry.shape) {
    const sh: ApiRequestShape = shapeEntry.shape;
    const systemBlocks = (sh.system || []).map((b) => ({
      chars: (b.text || '').length,
      preview: truncate((b.text || '').slice(0, 240), 240),
    }));
    const tools = (sh.tools || []).map((t) => ({
      name: t.name || '?',
      chars: JSON.stringify(t).length,
      descChars: (t.description || '').length,
    }));
    contextShape = {
      shapeHash: shapeEntry.shapeHash || null,
      systemChars: systemBlocks.reduce((a, b) => a + b.chars, 0),
      systemBlocks,
      tools,
      toolsChars: tools.reduce((a, t) => a + t.chars, 0),
      toolsCount: tools.length,
    };
  }

  // ---- content index (session content, deduped) ----
  const contentIndex: ContentItem[] = [];
  for (const t of turns) {
    if (t.kind === 'user' || t.kind === 'background' || t.kind === 'command') {
      contentIndex.push({
        spanId: t.id,
        category: 'user',
        subcategory: t.kind,
        chars: t.promptLength || 0,
        ts: t.startTs,
        label: truncate((t.prompt || '').replace(/\s+/g, ' ').trim(), 80),
      });
    }
  }
  for (const l of main.llmCalls) {
    const sid = `llm-${l.key}`;
    if (l.thinkingChars) contentIndex.push({ spanId: sid, category: 'thinking', subcategory: null, chars: l.thinkingChars, ts: l.startTs, label: 'thinking' });
    if (l.textChars) contentIndex.push({ spanId: sid, category: 'text', subcategory: null, chars: l.textChars, ts: l.startTs, label: 'assistant text' });
    if (l.toolUseChars) contentIndex.push({ spanId: sid, category: 'tool_use', subcategory: null, chars: l.toolUseChars, ts: l.startTs, label: `${l.toolUseIds.length} tool_use input` });
  }
  for (const c of main.toolCalls) {
    contentIndex.push({
      spanId: `tool-${c.id}`,
      category: 'tool_result',
      subcategory: c.category,
      chars: c.outputChars || 0,
      ts: c.endTs,
      label: `${c.name}${c.input ? ` · ${truncate(c.input, 60)}` : ''}`,
    });
  }
  for (const a of main.attachments) {
    const ti = findTurn(a.ts ?? 0);
    contentIndex.push({
      spanId: ti >= 0 ? `turn-${ti}` : null,
      category: 'attachment',
      subcategory: a.type,
      chars: a.chars,
      ts: a.ts,
      label: a.label,
    });
  }
  for (const it of subContent) contentIndex.push(it);

  const session: SessionDraft = {
    sessionId,
    title: meta.title,
    project: meta.project,
    cwd: meta.cwd,
    version: meta.version,
    gitBranch: meta.gitBranch,
    models: main.models,
    startedAt: startTs ? new Date(startTs).toISOString() : null,
    endedAt: endTs ? new Date(endTs).toISOString() : null,
    startTs,
    endTs,
    durationMs: Math.max(0, endTs - startTs),
    tokens,
    cost,
    stats: {
      turns: turns.length,
      llmCalls: 0,
      toolCalls: 0,
      skillCalls: 0,
      allCalls: 0,
      subagents: subagents.length,
      errors: errors.length,
      toolErrors: 0,
    },
    turns,
    spans,
    errors,
    subagents,
    contextShape,
    contentIndex,
  };

  const finalized = applyCallStats(session);
  syncTurnCallCounts(finalized);
  return finalized;
}

interface SessionMeta {
  title: string;
  project: string;
  cwd: string | null;
  version: string | null;
  gitBranch: string | null;
}

function extractSessionMeta(entries: TranscriptEntry[], sessionId: string, dir: string): SessionMeta {
  let cwd: string | null = null;
  let version: string | null = null;
  let gitBranch: string | null = null;
  let title: string | null = null;
  let lastPrompt: string | null = null;
  for (const d of entries) {
    if (!cwd && d.cwd) cwd = d.cwd;
    if (!version && d.version) version = d.version;
    if (!gitBranch && d.gitBranch) gitBranch = d.gitBranch;
    if (d.type === 'ai-title' && d.aiTitle) title = d.aiTitle;
    if (d.type === 'last-prompt' && d.lastPrompt) lastPrompt = d.lastPrompt;
  }
  const project = cwd || path.basename(dir).replace(/^-/, '').replace(/-/g, '/');
  return {
    title: title || lastPrompt || sessionId.slice(0, 8),
    project,
    cwd,
    version,
    gitBranch,
  };
}

function extractCost(costState: TranscriptEntry | null): Cost {
  if (!costState) return { cost_usd: null, cost_source: 'unknown', models: [] };
  const models: CostModel[] = Object.entries(costState.modelUsage || {}).map(([model, u]) => ({
    model,
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    thinkingTokens: u.thinkingTokens ?? 0,
    cacheReadInputTokens: u.cacheReadInputTokens ?? 0,
    cacheCreationInputTokens: u.cacheCreationInputTokens ?? 0,
    costUSD: u.costUSD ?? 0,
  }));
  return {
    cost_usd: costState.totalCostUSD ?? null,
    cost_source: costState.hasUnknownModelCost ? 'recomputed' : 'agent_reported',
    totalAPIDuration: costState.totalAPIDuration ?? null,
    totalToolDuration: costState.totalToolDuration ?? null,
    models,
  };
}

interface SubagentMeta {
  agentType?: string;
  name?: string;
  description?: string;
  model?: string;
  spawnDepth?: number;
  requestShape?: unknown;
  finished?: boolean;
}

function loadSubagents(
  dir: string,
  sessionId: string,
  spans: Span[],
  turns: Turn[],
  main: ParsedEntries,
  errors: SessionError[],
  subContent: ContentItem[] = []
): SubagentInfo[] {
  const subDir = path.join(dir, sessionId, 'subagents');
  const out: SubagentInfo[] = [];
  if (!fs.existsSync(subDir)) return out;
  let files: string[] = [];
  try {
    files = fs.readdirSync(subDir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return out;
  }

  for (const f of files) {
    const agentId = f.replace(/^agent-/, '').replace(/\.jsonl$/, '');
    const file = path.join(subDir, f);
    let entries: TranscriptEntry[];
    let parsed: ParsedEntries;
    try {
      entries = readJsonl(file);
      parsed = parseEntries(entries);
    } catch {
      continue;
    }
    if (!parsed.llmCalls.length && !parsed.toolCalls.length) continue;

    // meta
    let meta: SubagentMeta = {};
    try {
      meta = JSON.parse(fs.readFileSync(path.join(subDir, `agent-${agentId}.meta.json`), 'utf8')) as SubagentMeta;
    } catch {
      /* optional */
    }

    // link to parent tool call: any tool_use whose input mentions agentId
    let parentSpanId: string | null = null;
    for (const s of spans) {
      if (s.kind === 'tool' && s.detail?.inputFull?.includes(agentId)) {
        parentSpanId = s.id;
        break;
      }
    }

    const agentStart = Math.min(
      ...parsed.llmCalls.map((l) => l.startTs),
      ...parsed.toolCalls.map((c) => c.startTs),
      parsed.firstTs ?? Infinity,
    );
    const agentEnd = Math.max(
      ...parsed.llmCalls.map((l) => l.endTs),
      ...parsed.toolCalls.map((c) => c.endTs),
      parsed.lastTs ?? 0,
    );

    // fallback: attach to the turn active at agent start
    if (!parentSpanId) {
      let ti = -1;
      for (const t of turns) if (agentStart >= t.startTs) ti = t.index;
      parentSpanId = ti >= 0 ? `turn-${ti}` : null;
    }

    const agentSpanId = `agent-${agentId}`;
    const tokens = sumTokens(parsed.llmCalls.map((l) => l.tokens));
    const parentSpan = spans.find((s) => s.id === parentSpanId);
    const subTurnIndex = parentSpan?.turnIndex ?? (parentSpanId?.startsWith('turn-') ? Number(parentSpanId.slice(5)) : null);
    const subSpan: Span = {
      id: agentSpanId,
      parentId: parentSpanId,
      kind: 'subagent',
      name: meta.name || meta.agentType || 'subagent',
      label: `${meta.name || meta.agentType || 'subagent'}${meta.description ? ` · ${truncate(meta.description, 60)}` : ''}`,
      startTs: agentStart,
      endTs: agentEnd,
      durationMs: Math.max(0, agentEnd - agentStart),
      depth: 2,
      turnIndex: subTurnIndex,
      tokens,
      detail: {
        agentId,
        agentType: meta.agentType,
        name: meta.name,
        description: meta.description,
        model: meta.model,
        spawnDepth: meta.spawnDepth,
        requestShape: meta.requestShape,
        llmCalls: parsed.llmCalls.length,
        toolCalls: parsed.toolCalls.length,
        tokens,
        finished: meta.finished,
        transcript: path.relative(path.dirname(dir), file),
      },
    };
    spans.push(subSpan);

    for (const l of parsed.llmCalls) {
      spans.push({
        id: `${agentSpanId}:llm-${l.key}`,
        parentId: agentSpanId,
        kind: 'llm',
        name: l.model || 'llm_request',
        label: l.model || 'unknown model',
        startTs: l.startTs,
        endTs: l.endTs,
        durationMs: l.durationMs,
        depth: 3,
        turnIndex: subSpan.turnIndex,
        tokens: l.tokens,
        detail: {
          model: l.model,
          requestId: l.requestId,
          stopReason: l.stopReason,
          tokens: l.tokens,
          promptSize: l.tokens.input + l.tokens.cache_read + l.tokens.cache_write,
          thinkingMs: l.thinkingMs,
          thinking: truncate(l.thinking.join('\n\n'), 2000),
          texts: truncate(l.texts.join('\n\n'), 2000),
          toolUses: l.toolUseIds.length,
          toolUseIds: l.toolUseIds,
          inputTail: l.inputTail || null,
          maxTokens: l.maxTokens,
          betas: l.betas,
          thinkingChars: l.thinkingChars,
          textChars: l.textChars,
          toolUseChars: l.toolUseChars,
          subagent: agentId,
        },
      });
    }
    for (const c of parsed.toolCalls) {
      const spanId = `${agentSpanId}:tool-${c.id}`;
      spans.push({
        id: spanId,
        parentId: agentSpanId,
        kind: 'tool',
        toolName: c.name,
        toolCategory: c.category,
        name: c.name,
        label: `${c.name}${c.input ? ` · ${truncate(c.input, 80)}` : ''}`,
        startTs: c.startTs,
        endTs: c.endTs,
        durationMs: c.durationMs,
        depth: 4,
        turnIndex: subSpan.turnIndex,
        isError: c.isError,
        detail: {
          toolName: c.name,
          category: c.category,
          toolUseId: c.id,
          durationMs: c.durationMs,
          input: c.input,
          inputFull: c.inputFull,
          output: c.output,
          stderr: c.stderr,
          isError: c.isError,
          subagent: agentId,
        },
      });
      if (c.isError) {
        errors.push({
          errorId: `err-${agentId}-${c.id}`,
          type: 'tool_error',
          spanId,
          turnIndex: subSpan.turnIndex,
          ts: c.endTs,
          toolUseId: c.id,
          toolName: c.name,
          message: truncate(c.output || c.stderr || 'tool error', 500),
        });
      }
    }

    // content items for the Content Map (scoped to this subagent)
    const agentName = meta.name || meta.agentType || 'subagent';
    const pushContent = (it: ContentItem): number => subContent.push({ ...it, agentId, agentName });
    // the subagent's own task prompt (Claude Code marks it isMeta, so parseEntries skips it)
    for (const e of entries) {
      if (e.type !== 'user') continue;
      const content = e.message?.content;
      if (Array.isArray(content) && (content as WireContentBlock[]).some((b) => b && b.type === 'tool_result')) continue;
      const text = flattenContent(content);
      if (!text || !text.trim()) continue;
      pushContent({
        spanId: agentSpanId,
        category: 'user',
        subcategory: 'task',
        chars: text.length,
        ts: e.timestamp ? Date.parse(e.timestamp) : null,
        label: truncate(text.replace(/\s+/g, ' ').trim(), 80),
      });
      break;
    }
    for (const p of parsed.prompts) {
      const chars = p.textLength || 0;
      if (!chars) continue;
      pushContent({
        spanId: agentSpanId,
        category: 'user',
        subcategory: p.kind,
        chars,
        ts: p.ts,
        label: truncate(String(p.text || '').replace(/\s+/g, ' ').trim(), 80),
      });
    }
    for (const l of parsed.llmCalls) {
      const sid = `${agentSpanId}:llm-${l.key}`;
      if (l.thinkingChars) pushContent({ spanId: sid, category: 'thinking', subcategory: null, chars: l.thinkingChars, ts: l.startTs, label: 'thinking' });
      if (l.textChars) pushContent({ spanId: sid, category: 'text', subcategory: null, chars: l.textChars, ts: l.startTs, label: 'assistant text' });
      if (l.toolUseChars) pushContent({ spanId: sid, category: 'tool_use', subcategory: null, chars: l.toolUseChars, ts: l.startTs, label: `${l.toolUseIds.length} tool_use input` });
    }
    for (const c of parsed.toolCalls) {
      if (!c.outputChars) continue;
      pushContent({
        spanId: `${agentSpanId}:tool-${c.id}`,
        category: 'tool_result',
        subcategory: c.category,
        chars: c.outputChars,
        ts: c.endTs,
        label: `${c.name}${c.input ? ` · ${truncate(c.input, 60)}` : ''}`,
      });
    }

    out.push({
      agentId,
      name: meta.name || meta.agentType || 'subagent',
      agentType: meta.agentType,
      description: meta.description,
      model: meta.model,
      spanId: agentSpanId,
      parentSpanId,
      llmCalls: parsed.llmCalls.length,
      toolCalls: parsed.toolCalls.length,
      tokens,
      durationMs: subSpan.durationMs,
      startTs: agentStart,
      endTs: agentEnd,
    });
  }
  return out;
}

export interface SessionFileInfo {
  file: string;
  projectDir: string;
  project: string;
  sessionId: string;
  mtimeMs: number;
  size: number;
}

/** List top-level session files across projects. */
export function listSessionFiles(projectsDir: string): SessionFileInfo[] {
  const out: SessionFileInfo[] = [];
  let projects: fs.Dirent[] = [];
  try {
    projects = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const p of projects) {
    const dir = path.join(projectsDir, p.name);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(dir, f);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      out.push({
        file,
        projectDir: dir,
        project: p.name,
        sessionId: f.replace(/\.jsonl$/, ''),
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

// ---------------------------------------------------------------------------
// Schema-conformant Trace Bundle export (schemas/trace.schema.json)
// ---------------------------------------------------------------------------

const ISO = (ms: number): string => new Date(ms).toISOString();
const digestOrNull = (s: unknown): string | null => (s ? sha256digest(String(s)) : null);

type BundleSpanBase = Pick<
  TraceBundleSpan,
  'trace_id' | 'span_id' | 'parent_span_id' | 'turn_index' | 'seq' | 'name' | 'duration_ms' | 'status' | 'raw_ref' | 'extra'
>;

export function toBundle(session: Session): TraceBundle {
  const traceId = hex32(`agentlens:trace:${session.sessionId}`);
  const spanIdOf = (id: string | null | undefined): string => hex16(`agentlens:span:${session.sessionId}:${id}`);
  const callStats = session.callStats || computeCallStats(session.spans);

  const bundleSpans: TraceBundleSpan[] = [];
  const errors: TraceBundleError[] = session.errors.map((e) => ({
    error_id: e.errorId,
    trace_id: traceId,
    span_id: spanIdOf(e.spanId),
    turn_index: e.turnIndex ?? null,
    type: e.type || 'tool_error',
    error_class: e.toolName || null,
    message_digest: digestOrNull(e.message),
    message_ref: null,
    recoverable: false,
    related_tool_use_id: e.toolUseId ?? null,
    related_request_id: null,
    occurred_at: e.ts ? ISO(e.ts) : null,
  }));

  for (const s of session.spans) {
    if (s.kind === 'turn') continue;
    const base: BundleSpanBase = {
      trace_id: traceId,
      span_id: spanIdOf(s.id),
      parent_span_id: s.parentId ? spanIdOf(s.parentId) : null,
      turn_index: s.turnIndex ?? 0,
      seq: 0,
      name: s.kind === 'llm' ? 'claude_code.llm_request' : s.kind === 'tool' ? 'claude_code.tool' : s.kind,
      duration_ms: Math.round(s.durationMs || 0),
      status: s.isError ? 'error' : 'ok',
      raw_ref: null,
      extra: {},
    };
    if (s.kind === 'llm') {
      const t = s.tokens || zeroTokens();
      const d = s.detail || {};
      bundleSpans.push({
        ...base,
        kind: 'llm_call',
        model: d.model || 'unknown',
        provider: 'anthropic',
        query_source: d.querySource ?? null,
        tokens: t,
        cost: { cost_usd: 0, cost_source: 'unknown', pricing_table_version: null },
        retry_count: 0,
        stop_reason: d.stopReason ?? null,
        error_class: null,
      });
    } else if (s.kind === 'tool') {
      const d = s.detail || {};
      const isRetrieval = s.toolCategory
        ? (['file_read', 'search', 'web'] as ToolCategory[]).includes(s.toolCategory)
        : false;
      const argsStr = d.inputFull || '';
      const baseTool = {
        ...base,
        kind: (isRetrieval ? 'retrieval' : 'tool_call') as 'retrieval' | 'tool_call',
        tool_name: s.toolName || 'unknown',
        tool_name_safe: s.toolName || 'unknown',
        tool_use_id: d.toolUseId || s.id,
        category: isRetrieval ? (s.toolCategory as ToolCategory) : s.toolCategory || 'other',
        args_digest: digestOrNull(argsStr),
        args_ref: null,
        success: d.isError ? false : true,
        error_class: d.isError ? 'tool_error' : null,
        error_ref: null,
      };
      if (isRetrieval) {
        bundleSpans.push({
          ...baseTool,
          query_digest: digestOrNull(argsStr),
          query_ref: null,
          result_count: null,
          result_bytes: d.output ? d.output.length : null,
          cache_hit: null,
        });
      } else {
        bundleSpans.push({
          ...baseTool,
          output_digest: digestOrNull(d.output || ''),
          output_ref: null,
          output_bytes: d.output ? d.output.length : null,
          bash_command_class: d.category === 'shell' ? null : null,
          bash_argv0: null,
        });
      }
    } else if (s.kind === 'subagent') {
      // subagents are represented by their nested llm/tool spans; emit a marker as extra metadata on trace
    }
  }

  // seq per turn
  bundleSpans.sort((a, b) => (a.turn_index - b.turn_index) || 0);
  const seqByTurn = new Map<number, number>();
  for (const sp of bundleSpans) {
    const n = seqByTurn.get(sp.turn_index) || 0;
    sp.seq = n;
    seqByTurn.set(sp.turn_index, n + 1);
  }

  const turns: TraceBundleTurn[] = session.turns.map((t) => ({
    trace_id: traceId,
    turn_index: t.index,
    prompt_id: t.promptId ?? null,
    otel_trace_id: null,
    root_span_id: spanIdOf(t.id),
    user_prompt_digest: digestOrNull(t.prompt),
    user_prompt_ref: `raw:transcript:${session.sessionId}:turn-${t.index}`,
    user_prompt_length: t.promptLength,
    started_at: ISO(t.startTs),
    duration_ms: Math.round(t.durationMs),
    llm_calls_count: t.llmCount,
    tool_calls_count: t.toolCount,
    skill_calls_count: t.skillCount ?? 0,
    all_calls_count: (t.toolCount ?? 0) + (t.skillCount ?? 0),
    tokens: t.tokens,
    cost: { cost_usd: 0, cost_source: 'unknown', pricing_table_version: null },
    status: t.errors ? 'error' : 'ok',
    error_ref: null,
    compaction: session.spans.some((s) => s.kind === 'compact' && s.turnIndex === t.index),
  })) as TraceBundleTurn[];

  const rootSpanIds = session.turns.map((t) => spanIdOf(t.id));

  const bundle: TraceBundle = {
    schema_version: '2026-12-01',
    exported_at: ISO(Date.now()),
    session: {
      session_id: session.sessionId,
      agent: 'claude_code',
      agent_version: session.version ?? null,
      trace_group_id: session.sessionId,
      parent_session_id: null,
      started_at: session.startedAt || ISO(Date.now()),
      ended_at: session.endedAt,
      turn_count: session.turns.length,
    },
    trace: {
      trace_id: traceId,
      trace_group_id: session.sessionId,
      agent: 'claude_code',
      agent_version: session.version ?? null,
      adapter_version: 'claudecode-transcript@0.1.0',
      model: session.models[0] || 'unknown',
      session_id: session.sessionId,
      task_id: null,
      dataset_item_id: null,
      experiment_id: null,
      variant: null,
      repo_url: null,
      git_sha: null,
      env_fingerprint: null,
      started_at: session.startedAt || ISO(Date.now()),
      ended_at: session.endedAt,
      duration_ms: Math.round(session.durationMs),
      status: session.stats.errors ? 'error' : 'ok' as TraceBundleTrace['status'],
      stop_reason: null,
      turns_count: session.stats.turns,
      llm_calls_count: session.stats.llmCalls,
      tool_calls_count: callStats.toolCalls,
      skill_calls_count: callStats.skillCalls,
      all_calls_count: callStats.allCalls,
      errors_count: session.stats.errors,
      tokens: session.tokens,
      cost: {
        cost_usd: session.cost.cost_usd ?? 0,
        cost_source: session.cost.cost_source || 'unknown',
        pricing_table_version: null,
      },
      root_span_ids: rootSpanIds,
      ingested_at: null,
    },
    turns,
    spans: bundleSpans,
    errors,
  };
  return bundle;
}

/** Summary used by the session list. */
export function toSummary(session: Session): SessionSummary {
  return {
    sessionId: session.sessionId,
    title: session.title,
    project: session.project,
    cwd: session.cwd,
    version: session.version,
    gitBranch: session.gitBranch,
    models: session.models,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    durationMs: session.durationMs,
    tokens: session.tokens,
    cost: session.cost,
    stats: session.stats,
    callStats: session.callStats,
  };
}
