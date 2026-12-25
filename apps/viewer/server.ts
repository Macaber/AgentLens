#!/usr/bin/env node
// AgentLens local viewer — reads Claude Code local transcripts directly (no ClickHouse).
// Usage: node apps/viewer/server.ts [--port 8787] [--projects ~/.claude/projects] [--host 127.0.0.1]

import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { listSessionFiles, parseSessionFile, toBundle, toSummary } from './lib/transcript.ts';
import { listDshSessionFiles, readDshMeta, parseDshSessionFile } from './lib/dsh.ts';
import type { DshMeta, DshSessionFile } from './lib/dsh.ts';
import { listAntigravityFiles, parseAntigravityConversation } from './lib/antigravity.ts';
import type { AntigravityFile } from './lib/antigravity.ts';
import { listBocomcodeSessions, parseBocomcodeSession } from './lib/bocomcode.ts';
import type {
  ApiErrorResponse,
  HealthResponse,
  Session,
  SessionListItem,
  SessionsResponse,
  TraceBundle,
} from './public/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

interface ViewerArgs {
  port: number;
  host: string;
  projects: string;
  dsh: string;
  antigravity: string;
  bocomcode: string;
}

function parseArgs(argv: string[]): ViewerArgs {
  const out: ViewerArgs = {
    port: Number(process.env.PORT) || 8787,
    host: process.env.HOST || '127.0.0.1',
    projects: process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'),
    dsh: process.env.DSH_SESSIONS_DIR || path.join(os.homedir(), '.dsh', 'sessions'),
    antigravity: process.env.ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity'),
    bocomcode: process.env.BOCOMCODE_DATA_DIR || path.join(os.homedir(), '.bocomcode', 'work', 'data'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--projects') out.projects = path.resolve(argv[++i].replace(/^~/, os.homedir()));
    else if (a === '--dsh') out.dsh = path.resolve(argv[++i].replace(/^~/, os.homedir()));
    else if (a === '--antigravity') out.antigravity = path.resolve(argv[++i].replace(/^~/, os.homedir()));
    else if (a === '--bocomcode') out.bocomcode = path.resolve(argv[++i].replace(/^~/, os.homedir()));
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

interface CacheEntry {
  mtimeMs: number;
  size: number;
  session: Session;
}

const cache = new Map<string, CacheEntry>();

type DshIndexEntry = DshSessionFile & Partial<DshMeta> & { error?: string };

/** dsh sessionId -> { file, mtimeMs, size, parentSession, ... } */
const dshIndex = new Map<string, DshIndexEntry>();

function errMessage(e: unknown): string {
  const msg = e && typeof e === 'object' ? (e as { message?: unknown }).message : undefined;
  return String(msg || e);
}

function errStack(e: unknown): string {
  const stack = e && typeof e === 'object' ? (e as { stack?: unknown }).stack : undefined;
  return String(stack || e);
}

function scanDsh(): Map<string, DshIndexEntry> {
  let files: DshSessionFile[] = [];
  try {
    files = listDshSessionFiles(args.dsh);
  } catch {
    files = [];
  }
  const seen = new Set<string>();
  for (const f of files) {
    seen.add(f.sessionId);
    const hit = dshIndex.get(f.sessionId);
    if (hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size) continue;
    let meta: DshMeta | { sessionId: string; error: string };
    try {
      meta = readDshMeta(f.file);
    } catch (e) {
      meta = { sessionId: f.sessionId, error: errMessage(e) };
    }
    dshIndex.set(f.sessionId, { ...f, ...meta });
  }
  for (const k of [...dshIndex.keys()]) if (!seen.has(k)) dshIndex.delete(k);
  return dshIndex;
}

function loadDshSession(sessionId: string): Session | null {
  const idx = scanDsh();
  const meta = idx.get(sessionId);
  if (!meta) return null;
  const hit = cache.get(`dsh:${sessionId}`);
  if (hit && hit.mtimeMs === meta.mtimeMs && hit.size === meta.size) return hit.session;
  const childFiles = [...idx.values()]
    .filter((x) => x.parentSession === sessionId && x.origin === 'subagent')
    .map((x) => x.file);
  const session = parseDshSessionFile(meta.file, { childFiles });
  cache.set(`dsh:${sessionId}`, { mtimeMs: meta.mtimeMs, size: meta.size, session });
  return session;
}

/** antigravity conversationId -> summary row */
let agIndex: Map<string, AntigravityFile> | null = null;
let agSignature = '';

function antigravityRoots(): string[] {
  // desktop app root + sibling CLI root (e.g. ~/.gemini/antigravity + ~/.gemini/antigravity-cli)
  const roots = [args.antigravity];
  const cli = path.join(path.dirname(args.antigravity), 'antigravity-cli');
  if (cli !== args.antigravity && fs.existsSync(cli)) roots.push(cli);
  return roots;
}

function scanAntigravity(): Map<string, AntigravityFile> {
  const roots = antigravityRoots();
  const parts: string[] = [];
  for (const dir of roots) {
    for (const p of [path.join(dir, 'conversation_summaries.db'), path.join(dir, 'conversations')]) {
      try {
        parts.push(`${p}:${fs.statSync(p).mtimeMs}`);
      } catch {
        parts.push(`${p}:0`);
      }
    }
  }
  const sig = parts.join('|');
  if (agIndex && sig === agSignature) return agIndex;
  const rows = listAntigravityFiles(roots);
  agIndex = new Map(rows.map((r) => [r.sessionId, r]));
  agSignature = sig;
  return agIndex;
}

function loadAntigravitySession(sessionId: string): Session | null {
  const idx = scanAntigravity();
  const conv = idx.get(sessionId);
  if (!conv || !conv.file) return null;
  const hit = cache.get(`ag:${sessionId}`);
  if (hit && hit.mtimeMs === conv.mtimeMs && hit.size === conv.size) return hit.session;
  const children = [...idx.values()].filter((x) => x.parentId === sessionId);
  const session = parseAntigravityConversation(conv.file, { conv, children });
  cache.set(`ag:${sessionId}`, { mtimeMs: conv.mtimeMs, size: conv.size, session });
  return session;
}

function loadBocomcodeSession(sessionId: string): Session | null {
  const dbFile = path.join(args.bocomcode, 'bocom-agent.db');
  let st: fs.Stats;
  try {
    st = fs.statSync(dbFile);
  } catch {
    return null;
  }
  const hit = cache.get(`bc:${sessionId}`);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.session;
  const session = parseBocomcodeSession(args.bocomcode, sessionId);
  if (session) cache.set(`bc:${sessionId}`, { mtimeMs: st.mtimeMs, size: st.size, session });
  return session;
}

function loadSession(sessionId: string): Session | null {
  const files = listSessionFiles(args.projects);
  const f = files.find((x) => x.sessionId === sessionId);
  if (!f) return loadDshSession(sessionId) || loadAntigravitySession(sessionId) || loadBocomcodeSession(sessionId);
  const hit = cache.get(sessionId);
  if (hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size) return hit.session;
  const session = parseSessionFile(f.file, { projectDir: f.projectDir });
  cache.set(sessionId, { mtimeMs: f.mtimeMs, size: f.size, session });
  return session;
}

function listSummaries(): SessionListItem[] {
  const files = listSessionFiles(args.projects);
  const out: SessionListItem[] = [];
  for (const f of files) {
    try {
      const s = loadSession(f.sessionId);
      if (!s) continue;
      out.push({ ...toSummary(s), source: 'claude', mtimeMs: f.mtimeMs, size: f.size });
    } catch (e) {
      out.push({ sessionId: f.sessionId, project: f.project, title: f.sessionId, error: errMessage(e), mtimeMs: f.mtimeMs });
    }
  }
  // DeepSeek Harness sessions (subagent sidechains are not listed on their own)
  for (const meta of scanDsh().values()) {
    if (meta.origin === 'subagent') continue;
    try {
      const s = loadDshSession(meta.sessionId);
      if (!s) continue;
      out.push({ ...toSummary(s), source: 'dsh', mtimeMs: meta.mtimeMs, size: meta.size });
    } catch (e) {
      out.push({ sessionId: meta.sessionId, project: meta.cwd || meta.project, title: meta.sessionId, error: errMessage(e), mtimeMs: meta.mtimeMs });
    }
  }
  // Antigravity conversations (subagent conversations are attached to their parent)
  for (const conv of scanAntigravity().values()) {
    if (conv.parentId || !conv.file) continue;
    try {
      const s = loadAntigravitySession(conv.sessionId);
      if (!s) continue;
      out.push({ ...toSummary(s), source: 'antigravity', mtimeMs: conv.mtimeMs, size: conv.size });
    } catch (e) {
      out.push({ sessionId: conv.sessionId, project: conv.cwd, title: conv.title || conv.sessionId, error: errMessage(e), mtimeMs: conv.mtimeMs });
    }
  }
  // BocomCode (opencode v2 fork) sessions — subagent sessions are attached to their parent
  try {
    const dbFile = path.join(args.bocomcode, 'bocom-agent.db');
    const st = fs.statSync(dbFile);
    for (const sc of listBocomcodeSessions(args.bocomcode)) {
      if (sc.parentId) continue;
      try {
        const s = loadBocomcodeSession(sc.sessionId);
        if (!s) continue;
        out.push({ ...toSummary(s), source: 'bocomcode', mtimeMs: st.mtimeMs, size: st.size });
      } catch (e) {
        out.push({ sessionId: sc.sessionId, project: sc.directory, title: sc.title || sc.sessionId, error: errMessage(e), mtimeMs: st.mtimeMs });
      }
    }
  } catch {
    /* no bocomcode data */
  }
  return out;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

type JsonResponseBody = HealthResponse | SessionsResponse | Session | TraceBundle | ApiErrorResponse;

function sendJson(res: ServerResponse, code: number, body: JsonResponseBody): void {
  const s = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(s),
  });
  res.end(s);
}

const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const p = decodeURIComponent(url.pathname);

  try {
    if (p === '/api/health') return sendJson(res, 200, { ok: true, projects: args.projects } satisfies HealthResponse);
    if (p === '/api/sessions') return sendJson(res, 200, { sessions: listSummaries() } satisfies SessionsResponse);
    const m = p.match(/^\/api\/session\/([^/]+)(\/bundle)?$/);
    if (m) {
      const session = loadSession(m[1]);
      if (!session) return sendJson(res, 404, { error: 'session not found' });
      if (m[2]) return sendJson(res, 200, toBundle(session));
      return sendJson(res, 200, session);
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });

    // static
    const rel = p === '/' ? '/index.html' : p;
    const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    sendJson(res, 500, { error: errStack(e) });
  }
});

server.listen(args.port, args.host, () => {
  console.log(`AgentLens viewer: http://${args.host}:${args.port}`);
  console.log(`Reading Claude Code transcripts from: ${args.projects}`);
  console.log(`Reading DeepSeek Harness sessions from: ${args.dsh}`);
  console.log(`Reading Antigravity conversations from: ${args.antigravity}`);
  console.log(`Reading BocomCode data from: ${args.bocomcode}`);
});
