/* AgentLens local viewer — TypeScript compiled to public/dist via tsc, no bundler.
   Design spec: docs/viewer-design-spec.md */

import { computeCallStats, isSkillSpan, UNKNOWN_TOOL_NAME } from './call-stats.ts';
import {
  TIME_RANGE_LABELS,
  TIME_RANGE_OPTIONS,
  filterSessionsByTimeRange,
  isTimeRangePreset,
  parseStartedAt,
  readStoredTimeRange,
  writeStoredTimeRange,
} from './time-filter.ts';
import type { StorageLike } from './time-filter.ts';
import { nextTheme, readStoredTheme, writeStoredTheme } from './theme.ts';
import type {
  CompressionGap,
  CompressionSeg,
  CompressionState,
  ContentCategoryNode,
  ContentLeaf,
  ContextSeriesItem,
  FilterKey,
  HealthResponse,
  SessionsResponse,
  Session,
  SessionListItem,
  Span,
  SpanDetail,
  Tokens,
  Turn,
  ThemeMode,
  ViewName,
  ViewerState,
} from './types.ts';

const state: ViewerState = {
  sessions: [],
  session: null,
  view: 'trace', // trace | context | content
  viewRange: { start: 0, end: 1 },
  zoom: 1,
  collapse: true,
  density: 'compact',
  filter: 'all',
  search: '',
  sourceFilter: 'all',
  timeRange: 'all',
  theme: 'light',
  sortDir: 'desc',
  collapsedProjects: new Set<string>(),
  selectedId: null,
  spanById: new Map<string, Span>(),
  subagentDescendants: new Set<string>(),
  compression: { segs: [], gaps: [], total: 1 },
  ctx: { series: [], limit: 200000, selected: null, compacts: [] },
  cm: { mode: 'treemap', category: null, selected: null, data: null },
  dirty: { context: true, content: true },
};

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

function safeLocalStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function renderThemeToggle(): void {
  const btn = $('theme-toggle');
  if (!btn) return;
  const dark = state.theme === 'dark';
  const ico = btn.querySelector('.theme-toggle-ico');
  const label = btn.querySelector('.theme-toggle-label');
  const title = dark ? '切换到浅色主题' : '切换到暗色主题';
  if (ico) ico.textContent = dark ? '☀' : '☾';
  if (label) label.textContent = dark ? '浅色' : '暗色';
  btn.title = title;
  btn.setAttribute('aria-label', title);
}

function setTheme(theme: ThemeMode, persist: boolean): void {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  if (persist) writeStoredTheme(safeLocalStorage(), theme);
  renderThemeToggle();
}

const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const fmtDur = (ms: number | null | undefined): string => {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  if (m < 60) return `${m}m${String(rem).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
};
const fmtTok = (n: number | null | undefined): string => {
  if (n == null) return '—';
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
};
const fmtEst = (n: number): string => `≈${fmtTok(n)}`;
const fmtCost = (c: number | null | undefined): string => (c == null ? '—' : `$${Number(c).toFixed(4)}`);
const pct = (n: number, total: number): number => (total ? (n / total) * 100 : 0);
const fmtPct = (n: number, total: number): string => `${pct(n, total).toFixed(1)}%`;

const fmtTime = (ms: number | null | undefined): string => {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtClock = (ms: number | null | undefined): string => {
  const d = new Date(ms ?? 0);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const fmtHM = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
};
const midTruncate = (s: unknown, n: number): string => {
  const str = String(s || '');
  if (str.length <= n) return str;
  const head = Math.ceil((n - 1) / 2);
  const tail = Math.floor((n - 1) / 2);
  return `${str.slice(0, head)}…${str.slice(str.length - tail)}`;
};

const ICONS: Record<string, string> = { turn: '◆', llm: '✦', tool: '⚙', subagent: '⛓', compact: '⇲' };
const SRC_LABEL: Record<string, string> = { claude: 'claude', dsh: 'dsh', antigravity: 'antigravity', bocomcode: 'bocomcode' };
const SRC_TITLE: Record<string, string> = { claude: 'Claude Code', dsh: 'DeepSeek Harness', antigravity: 'Google Antigravity', bocomcode: 'BocomCode (opencode v2)' };
// Theme-sensitive data colors reference CSS custom properties so the palette
// switches instantly between light and dark without re-rendering views.
const TOOL_COLOR: Record<string, string> = {
  shell: 'var(--c-shell)',
  file_read: 'var(--c-read)',
  file_edit: 'var(--c-edit)',
  search: 'var(--c-search)',
  web: 'var(--c-web)',
  agent: 'var(--c-agent)',
  skill: 'var(--c-skill)',
  mcp: 'var(--c-mcp)',
  other: 'var(--c-other)',
};
const CAT_COLOR: Record<string, string> = {
  user: 'var(--c-user)',
  thinking: 'var(--c-thinking)',
  text: 'var(--c-text)',
  tool_use: 'var(--c-tooluse)',
  tool_result: 'var(--c-other)',
  attachment: 'var(--c-attach)',
  subagent: 'var(--c-agent)',
};
const CAT_LABEL: Record<string, string> = {
  user: '用户输入',
  thinking: '思考',
  text: '助手文本',
  tool_use: '工具入参',
  tool_result: '工具输出',
  attachment: '附件',
  subagent: '子代理内容',
};
const TOOL_LABEL: Record<string, string> = {
  shell: 'Bash',
  file_read: '读文件',
  file_edit: '改文件',
  search: '搜索',
  web: '联网',
  agent: '子代理',
  skill: 'Skill',
  mcp: 'MCP',
  other: '其他',
};

// ---------------------------------------------------------------- boot

async function boot(): Promise<void> {
  state.timeRange = readStoredTimeRange(safeLocalStorage());
  state.theme = readStoredTheme(safeLocalStorage());
  setTheme(state.theme, false);
  bindEvents();
  const res = await fetch('/api/health');
  const health = (await res.json()) as HealthResponse;
  $('source-path').textContent = health.projects || '';
  $('source-path').title = health.projects || '';
  await loadSessions();
  const h = parseHash();
  if (h && h.id) openSession(h.id, h);
  else if (state.sessions.length) openSession(state.sessions[0].sessionId, h);
  else showEmpty('还没有找到会话', '正在读取 ~/.claude/projects 下的 JSONL。跑一次 Claude Code 再回来。');
}

function showEmpty(title: string, sub: string): void {
  $('empty').classList.remove('hidden');
  $('content').classList.add('hidden');
  const titleEl = $('empty').querySelector('.empty-title') as HTMLElement;
  const subEl = $('empty').querySelector('.empty-sub') as HTMLElement;
  titleEl.textContent = title;
  subEl.textContent = sub;
}

const VIEW_NAMES: readonly ViewName[] = ['trace', 'context', 'content'];
const FILTER_KEYS: readonly FilterKey[] = ['all', 'llm', 'tool', 'skill', 'bash', 'subagent', 'compact', 'error'];

function isViewName(value: unknown): value is ViewName {
  return typeof value === 'string' && (VIEW_NAMES as readonly string[]).includes(value);
}

function isFilterKey(value: unknown): value is FilterKey {
  return typeof value === 'string' && (FILTER_KEYS as readonly string[]).includes(value);
}

function bindEvents(): void {
  $('search').addEventListener('input', (e) => {
    state.search = (e.target as HTMLInputElement).value.trim().toLowerCase();
    renderSessionList();
  });
  $('sort-btn').addEventListener('click', () => {
    state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
    $('sort-btn').textContent = state.sortDir === 'desc' ? '最新在前 ↓' : '最早在前 ↑';
    renderSessionList();
  });
  $('theme-toggle').addEventListener('click', () => setTheme(nextTheme(state.theme), true));
  $('refresh').addEventListener('click', async () => {
    await loadSessions();
    if (state.session) openSession(state.session.sessionId, { view: state.view, span: state.selectedId });
  });
  $('detail-close').addEventListener('click', () => selectSpan(null));
  $('toggle-sidebar').addEventListener('click', () => $('sidebar').classList.toggle('is-open'));
  $('copy-link').addEventListener('click', () => {
    copyText(location.href);
    toast('已复制深链');
  });
  $('open-bundle').addEventListener('click', () => {
    if (!state.session) return;
    window.open(`/api/session/${encodeURIComponent(state.session.sessionId)}/bundle`, '_blank');
  });
  $('tabs').addEventListener('click', (e) => {
    const t = (e.target as Element).closest('.tab') as HTMLElement | null;
    if (t) setView(t.dataset.view);
  });
  $('zoom-in').addEventListener('click', () => zoomBy(1.6));
  $('zoom-out').addEventListener('click', () => zoomBy(1 / 1.6));
  $('zoom-fit').addEventListener('click', () => {
    state.zoom = 1;
    state.viewRange = { start: 0, end: totalMs() };
    renderTimeline();
  });
  $('toggle-collapse').addEventListener('click', () => {
    state.collapse = !state.collapse;
    $('toggle-collapse').classList.toggle('is-active', state.collapse);
    state.zoom = 1;
    state.viewRange = { start: 0, end: totalMs() };
    renderTimeline();
  });
  $('toggle-density').addEventListener('click', () => {
    state.density = state.density === 'compact' ? 'comfy' : 'compact';
    $('toggle-density').textContent = state.density === 'compact' ? '舒适' : '紧凑';
    document.documentElement.style.setProperty('--row-h', state.density === 'compact' ? '24px' : '30px');
    renderTimeline();
  });
  $('cm-mode').addEventListener('click', (e) => {
    const s = (e.target as Element).closest('.seg') as HTMLElement | null;
    if (!s) return;
    const mode = s.dataset.mode;
    if (mode === 'bars' || mode === 'treemap') state.cm.mode = mode;
    $('cm-mode').querySelectorAll('.seg').forEach((x) => x.classList.toggle('is-active', (x as HTMLElement).dataset.mode === state.cm.mode));
    renderContentBody();
  });
  // delegated detail actions / collapsibles
  $('detail-body').addEventListener('click', (e) => {
    const target = e.target as Element;
    const toggle = target.closest('[data-toggle]') as HTMLElement | null;
    if (toggle) {
      const pre = toggle.closest('.dsec, .block-wrap')?.querySelector('pre.block');
      if (pre) {
        pre.classList.toggle('is-open');
        toggle.textContent = pre.classList.contains('is-open') ? '收起' : '展开全部';
      }
      return;
    }
    const sel = target.closest('[data-select-span]') as HTMLElement | null;
    if (sel) {
      selectSpan(sel.dataset.selectSpan);
      return;
    }
    const copy = target.closest('[data-copy]') as HTMLElement | null;
    if (copy) {
      copyText(copy.dataset.copy || '');
      toast('已复制');
      return;
    }
    const act = target.closest('[data-act]') as HTMLElement | null;
    if (act) {
      const a = act.dataset.act;
      if (a === 'goto-trace') {
        setView('trace');
        scrollToSelectedRow();
      } else if (a === 'goto-context') {
        setView('context');
        if (state.selectedId) {
          state.ctx.selected = state.selectedId;
          renderContextCompose();
          renderContextChart();
        }
      } else if (a === 'goto-content') {
        setView('content');
      }
    }
  });
  window.addEventListener('resize', debounce(() => {
    if (!state.session) return;
    if (state.view === 'trace') renderTimeline();
    if (state.view === 'context') renderContextChart();
    if (state.view === 'content') renderContentBody();
  }, 150));
  window.addEventListener('hashchange', () => {
    const h = parseHash();
    if (h && h.id && state.session?.sessionId !== h.id) openSession(h.id, h);
    else if (h && h.view && h.view !== state.view) setView(h.view, true);
  });
  window.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    if (target.matches('input, textarea')) {
      if (e.key === 'Escape') target.blur();
      return;
    }
    if (e.key === '1') setView('trace');
    else if (e.key === '2') setView('context');
    else if (e.key === '3') setView('content');
    else if (e.key === 'Escape') selectSpan(null);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      if (state.view === 'context' && state.ctx.series.length) {
        const i = state.ctx.series.findIndex((s) => s.spanId === state.ctx.selected);
        const next = Math.max(0, Math.min(state.ctx.series.length - 1, (i < 0 ? 0 : i) + (e.key === 'ArrowRight' ? 1 : -1)));
        state.ctx.selected = state.ctx.series[next].spanId;
        selectSpan(state.ctx.series[next].spanId);
      }
    }
  });
  document.addEventListener('mousemove', (e) => {
    const el = (e.target as Element | null)?.closest?.('[data-tip]') as HTMLElement | null | undefined;
    if (!el) {
      if (state._tipEl) {
        state._tipEl = null;
        hideTip();
      }
      return;
    }
    if (state._tipEl !== el) {
      state._tipEl = el;
      showTip(el.dataset.tip || '', el);
    }
  });
}

interface ParsedHash {
  id: string;
  view: string;
  span: string | null;
}

function parseHash(): ParsedHash | null {
  const m = location.hash.match(/^#\/s\/([^?]+)(?:\?(.*))?$/);
  if (!m) return null;
  const q = new URLSearchParams(m[2] || '');
  return {
    id: decodeURIComponent(m[1]),
    view: q.get('view') || 'trace',
    span: q.get('span') || null,
  };
}
function syncHash(): void {
  if (!state.session) return;
  const q = new URLSearchParams();
  if (state.view && state.view !== 'trace') q.set('view', state.view);
  if (state.selectedId) q.set('span', state.selectedId);
  const qs = q.toString();
  const hash = `#/s/${encodeURIComponent(state.session.sessionId)}${qs ? `?${qs}` : ''}`;
  if (location.hash !== hash) history.replaceState(null, '', hash);
}

function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void {
  let t: number | undefined;
  return (...a: A) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

function copyText(s: string): void {
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(s).catch(() => {});
}
let toastTimer: number | undefined;
function toast(msg: string): void {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 1400);
}

function showTip(html: string, anchorEl: Element): void {
  const tip = $('tip');
  tip.innerHTML = html;
  tip.classList.remove('hidden');
  const r = anchorEl.getBoundingClientRect();
  const tr = tip.getBoundingClientRect();
  let x = r.right + 10;
  if (x + tr.width > window.innerWidth - 8) x = Math.max(8, r.left - tr.width - 10);
  let y = r.top;
  if (y + tr.height > window.innerHeight - 8) y = Math.max(8, window.innerHeight - tr.height - 8);
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
function hideTip(): void {
  $('tip').classList.add('hidden');
}

// ---------------------------------------------------------------- sidebar

async function loadSessions(): Promise<void> {
  const res = await fetch('/api/sessions');
  const data = (await res.json()) as SessionsResponse;
  state.sessions = data.sessions || [];
  renderSessionList();
}

function renderTimeFilter(): void {
  const host = $('time-filter');
  if (!host) return;
  host.innerHTML = TIME_RANGE_OPTIONS.map((opt) => {
    const active = opt.key === state.timeRange;
    return `<button type="button" class="time-seg${active ? ' is-active' : ''}" data-range="${opt.key}" title="${esc(opt.title)}" aria-pressed="${active}">${esc(opt.label)}</button>`;
  }).join('');
  host.querySelectorAll('.time-seg').forEach((el) => {
    el.addEventListener('click', () => {
      const next = (el as HTMLElement).dataset.range;
      if (!isTimeRangePreset(next) || next === state.timeRange) return;
      state.timeRange = next;
      writeStoredTimeRange(safeLocalStorage(), next);
      renderSessionList();
    });
  });
}

function renderSourceFilter(scope: readonly SessionListItem[] = state.sessions): void {
  const host = $('src-filter');
  if (!host) return;
  const counts: Record<string, number> = { all: scope.length };
  for (const s of scope) {
    const k = s.source || 'other';
    counts[k] = (counts[k] || 0) + 1;
  }
  const order = ['all', 'claude', 'dsh', 'antigravity', 'bocomcode'];
  const keys = order.filter((k) => k === 'all' || counts[k] || k === state.sourceFilter);
  for (const k of Object.keys(counts)) if (!keys.includes(k)) keys.push(k);
  host.innerHTML = keys
    .map(
      (k) =>
        `<button class="src-chip ${k === state.sourceFilter ? 'is-active' : ''} ${esc(k)}" data-src="${esc(k)}" title="${esc(k === 'all' ? '全部来源' : SRC_TITLE[k] || k)}">${esc(k === 'all' ? '全部' : SRC_LABEL[k] || k)}<span class="n">${counts[k] || 0}</span></button>`
    )
    .join('');
  host.querySelectorAll('.src-chip').forEach((el) => {
    el.addEventListener('click', () => {
      state.sourceFilter = (el as HTMLElement).dataset.src || 'all';
      renderSessionList();
    });
  });
}

function sessionItemEl(s: SessionListItem): HTMLElement {
  const el = document.createElement('div');
  el.className = 'session-item' + (state.session?.sessionId === s.sessionId ? ' is-active' : '');
  const t: Partial<Tokens> = s.tokens || {};
  const promptTok = (t.input || 0) + (t.cache_read || 0) + (t.cache_write || 0);
  const total = promptTok + (t.output || 0) || 1;
  el.innerHTML = `
      <div class="si-title">${esc(s.title || s.sessionId)}</div>
      <div class="si-meta">
        ${s.source ? `<span class="si-src ${esc(s.source)}" title="${esc(SRC_TITLE[s.source] || s.source)}">${esc(SRC_LABEL[s.source] || s.source)}</span>` : ''}
        <span>${esc(fmtTime(parseStartedAt(s.startedAt)))}</span>
        <span>${esc(fmtDur(s.durationMs))}</span>
        ${s.stats?.errors ? '<span class="si-dot-err" title="有错误"></span>' : ''}
        <span class="si-num">${esc(fmtTok(total))}</span>
      </div>
      <div class="si-bar">
        <i style="width:${(pct(t.cache_read || 0, total)).toFixed(1)}%;background:var(--tok-cache-read)"></i>
        <i style="width:${(pct(t.input || 0, total)).toFixed(1)}%;background:var(--tok-input)"></i>
        <i style="width:${(pct(t.output || 0, total)).toFixed(1)}%;background:var(--tok-output)"></i>
      </div>`;
  el.title = `${s.title || ''}\n${s.cwd || ''}`;
  el.addEventListener('click', () => openSession(s.sessionId));
  return el;
}

interface ProjectGroup {
  key: string;
  label: string;
  items: SessionListItem[];
  latest: number;
}

function renderSessionList(): void {
  const now = Date.now();
  const timed = filterSessionsByTimeRange(state.sessions, state.timeRange, now);
  renderTimeFilter();
  renderSourceFilter(timed);
  const list = $('session-list');
  const q = state.search;
  const src = state.sourceFilter;
  const dir = state.sortDir === 'asc' ? 1 : -1;
  const tsOf = (s: SessionListItem): number => parseStartedAt(s.startedAt) ?? 0;

  const items = timed
    .filter((s) => src === 'all' || s.source === src)
    .filter((s) => !q || [s.title, s.project, s.cwd, s.sessionId, ...(s.models || [])].join(' ').toLowerCase().includes(q))
    .sort((a, b) => (tsOf(a) - tsOf(b)) * dir);

  // group by project folder
  const groups = new Map<string, ProjectGroup>();
  for (const s of items) {
    const key = s.cwd || s.project || '(未命名项目)';
    let g = groups.get(key);
    if (!g) {
      g = { key, label: key.split('/').filter(Boolean).slice(-1)[0] || key, items: [], latest: 0 };
      groups.set(key, g);
    }
    g.items.push(s);
    g.latest = Math.max(g.latest, tsOf(s));
  }
  const ordered = [...groups.values()].sort((a, b) => (a.latest - b.latest) * dir);

  const countEl = $('list-count');
  if (countEl) countEl.textContent = `${items.length} 个会话 · ${ordered.length} 个项目`;

  list.innerHTML = '';
  for (const g of ordered) {
    const collapsed = state.collapsedProjects.has(g.key);
    const head = document.createElement('button');
    head.className = 'proj-head' + (collapsed ? ' is-collapsed' : '');
    head.title = g.key;
    head.innerHTML = `<span class="proj-caret">${collapsed ? '▸' : '▾'}</span><span class="proj-name">${esc(g.label)}</span><span class="proj-count">${g.items.length}</span>`;
    head.addEventListener('click', () => {
      if (state.collapsedProjects.has(g.key)) state.collapsedProjects.delete(g.key);
      else state.collapsedProjects.add(g.key);
      renderSessionList();
    });
    list.appendChild(head);
    if (collapsed) continue;
    const wrap = document.createElement('div');
    wrap.className = 'proj-items';
    for (const s of g.items) wrap.appendChild(sessionItemEl(s));
    list.appendChild(wrap);
  }
  if (!items.length) {
    const rangeActive = state.timeRange !== 'all';
    const rangeLabel = TIME_RANGE_LABELS[state.timeRange];
    const msg =
      q && rangeActive
        ? `「${rangeLabel}」内没有匹配「${q}」的会话`
        : q
          ? `没有匹配「${q}」的会话`
          : rangeActive
            ? `「${rangeLabel}」内没有会话`
            : '没有符合筛选条件的会话';
    list.innerHTML = `<div class="placeholder">${esc(msg)}</div>`;
  }
}

// ---------------------------------------------------------------- session

interface OpenSessionOpts {
  view?: ViewName | string | null;
  span?: string | null;
}

async function openSession(sessionId: string, opts: OpenSessionOpts | null = {}): Promise<void> {
  const options: OpenSessionOpts = opts || {};
  const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}`);
  if (!res.ok) {
    toast(`读取会话失败：${sessionId}`);
    return;
  }
  const session = (await res.json()) as Session;
  state.session = session;
  state.filter = 'all';
  state.selectedId = null;
  state.zoom = 1;
  state.density = 'compact';
  document.documentElement.style.setProperty('--row-h', '24px');
  state.compression = buildCompression(session.spans);
  state.spanById = new Map(session.spans.map((s) => [s.id, s]));
  state.subagentDescendants = computeSubagentDescendants(session.spans);
  state.viewRange = { start: 0, end: totalMs() };
  state.dirty = { context: true, content: true };
  state.ctx.selected = null;
  state.cm.category = null;
  state.cm.data = null;

  $('empty').classList.add('hidden');
  $('content').classList.remove('hidden');
  document.title = `AgentLens · ${session.title || sessionId}`;
  selectSpan(null, { silent: true });
  renderSessionList();
  renderAppbar();
  renderMetaStrip();
  renderTrace();
  renderContextMetrics();
  renderContentAll();

  const view = options.view || 'trace';
  state.view = null;
  setView(view, true);
  if (options.span && state.spanById.has(options.span)) {
    selectSpan(options.span);
  }
}

function computeSubagentDescendants(spans: readonly Span[]): Set<string> {
  const byId = new Map(spans.map((s) => [s.id, s]));
  const subIds = new Set(spans.filter((s) => s.kind === 'subagent').map((s) => s.id));
  const out = new Set<string>();
  for (const s of spans) {
    let cur: Span | undefined = s;
    const seen = new Set<string>();
    while (cur && cur.parentId && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      if (subIds.has(cur.parentId)) {
        out.add(s.id);
        break;
      }
      cur = byId.get(cur.parentId);
    }
  }
  return out;
}

function renderAppbar(): void {
  const s = state.session;
  if (!s) return;
  $('crumb-title').textContent = s.title || s.sessionId;
  $('crumb-title').title = s.title || s.sessionId;
  $('crumb-sub').textContent = s.sessionId.slice(0, 8);
}

function renderMetaStrip(): void {
  const s = state.session;
  if (!s) return;
  const compacts = s.spans.filter((x) => x.kind === 'compact').length;
  const parts = [
    `<span class="m-path" title="${esc(s.cwd || '')}">${esc(midTruncate(s.cwd || s.project || '', 44))}</span>`,
    `<span>${esc(fmtTime(s.startTs))} → ${esc(fmtHM(s.endTs))}</span>`,
    `${esc(s.version ? (/^\d/.test(s.version) ? 'v' + s.version : s.version) : 'v?')}`,
    s.gitBranch ? `<span>branch ${esc(s.gitBranch)}</span>` : '',
    `<span>${esc((s.models || []).join(', ') || '—')}</span>`,
    compacts ? `<span>${compacts} 个压缩</span>` : '',
  ].filter(Boolean);
  $('meta-strip').innerHTML = parts.join('<span class="sep">·</span>');
}

function setView(view: string | null | undefined, skipHash = false): void {
  const v: ViewName = isViewName(view) ? view : 'trace';
  state.view = v;
  $('tabs').querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', (t as HTMLElement).dataset.view === v));
  VIEW_NAMES.forEach((name) => $(`view-${name}`).classList.toggle('hidden', name !== v));
  if (v === 'context') {
    if (state.dirty.context) {
      buildContextData();
      state.dirty.context = false;
    }
    renderContextMetrics();
    renderContextChart();
    renderContextCompose();
    renderContextSide();
  }
  if (v === 'content') {
    if (state.dirty.content) {
      buildContentData();
      state.dirty.content = false;
    }
    renderContentAll();
  }
  if (v === 'trace') renderTimeline();
  if (!skipHash) syncHash();
}

// ---------------------------------------------------------------- trace view

function renderTrace(): void {
  renderCards();
  renderCallDist();
  renderChips();
  renderTimeline();
}

function renderCards(): void {
  const s = state.session;
  if (!s) return;
  const t: Partial<Tokens> = s.tokens || {};
  const llmSpans = s.spans.filter((x) => x.kind === 'llm');
  const toolSpans = s.spans.filter((x) => x.kind === 'tool');
  const callStats = computeCallStats(s.spans);
  const nonSkillToolSpans = toolSpans.filter((x) => !isSkillSpan(x));
  const bashCount = nonSkillToolSpans.filter((x) => x.toolCategory === 'shell').length;
  const promptTok = (t.input || 0) + (t.cache_read || 0) + (t.cache_write || 0);
  const avgLlm = llmSpans.length ? llmSpans.reduce((a, x) => a + x.durationMs, 0) / llmSpans.length : 0;
  const promptSizes = llmSpans.map((x) => (x.tokens?.input || 0) + (x.tokens?.cache_read || 0) + (x.tokens?.cache_write || 0));
  const avgPrompt = promptSizes.length ? promptSizes.reduce((a, b) => a + b, 0) / promptSizes.length : 0;
  const totalToolMs = nonSkillToolSpans.reduce((a, x) => a + x.durationMs, 0);
  const totalLlmMs = llmSpans.reduce((a, x) => a + x.durationMs, 0);

  const cards = [
    { k: '会话时长', v: fmtDur(s.durationMs), s: `${fmtTime(s.startTs)} 起` },
    { k: 'Turns', v: s.stats.turns, s: `${s.stats.turns} 个 prompt / 通知` },
    { k: 'LLM 调用', v: llmSpans.length, s: `平均 ${fmtDur(avgLlm)} · 共 ${fmtDur(totalLlmMs)}` },
    { k: '工具调用', v: callStats.toolCalls, s: `不含 Skill · Bash ${bashCount} · 共 ${fmtDur(totalToolMs)}` },
    { k: 'Skill 调用', v: callStats.skillCalls, s: `合计 ${callStats.allCalls} 次 = Tool + Skill` },
    { k: '子代理', v: s.stats.subagents, s: s.subagents.map((a) => a.name).join(', ') || '无' },
    { k: '错误', v: s.stats.errors, s: s.stats.errors ? '含工具报错' : '无' },
    { k: '提示 tokens', v: fmtTok(promptTok), s: `input ${fmtTok(t.input)} · cache ${fmtTok((t.cache_read || 0) + (t.cache_write || 0))}` },
    { k: '输出 tokens', v: fmtTok(t.output), s: `thinking ${fmtTok(t.reasoning)}` },
    { k: '平均 prompt', v: fmtTok(Math.round(avgPrompt)), s: '每次 LLM 调用' },
    { k: '成本', v: fmtCost(s.cost?.cost_usd), s: s.cost?.cost_source === 'recomputed' ? '按定价估算' : s.cost?.cost_source || '未知' },
  ];
  $('cards').innerHTML = cards
    .map((c) => `<div class="metric"><div class="metric-k">${esc(c.k)}</div><div class="metric-v">${esc(c.v)}</div><div class="metric-s">${esc(c.s)}</div></div>`)
    .join('');
}

function renderCallDist(): void {
  const el = $('call-dist');
  if (!el || !state.session) return;
  const stats = computeCallStats(state.session.spans);
  const pills = stats.byTool
    .map(
      ({ name, count }) =>
        `<span class="call-pill${name === UNKNOWN_TOOL_NAME ? ' is-unknown' : ''}" title="${esc(name === UNKNOWN_TOOL_NAME ? '缺失工具名（unknown）' : name)}"><span class="call-pill-name">${esc(name)}</span><b>${count}</b></span>`
    )
    .join('');
  const toolList = stats.toolCalls
    ? `<span class="call-dist-label">工具分布</span><span class="call-pills">${pills}</span>`
    : `<span class="call-dist-empty">${stats.skillCalls ? '无非 Skill 工具调用' : '无工具 / Skill 调用记录'}</span>`;
  el.innerHTML = `<div class="call-dist">
    <div class="call-dist-head">
      <span class="call-dist-title">调用分布</span>
      <span class="call-dist-stat"><span class="call-dist-k">Tool</span><b>${stats.toolCalls}</b><span class="call-dist-note">不含 Skill</span></span>
      <span class="call-dist-stat is-skill"><i class="call-dot"></i><span class="call-dist-k">Skill</span><b>${stats.skillCalls}</b><span class="call-dist-note">单独计数</span></span>
      <span class="call-dist-stat is-all"><span class="call-dist-k">合计</span><b>${stats.allCalls}</b><span class="call-dist-note">= Tool + Skill</span></span>
    </div>
    <div class="call-dist-body">${toolList}</div>
  </div>`;
}

function renderChips(): void {
  const s = state.session;
  if (!s) return;
  const spans = s.spans;
  const callStats = computeCallStats(spans);
  const counts: Record<FilterKey, number> = {
    all: spans.length,
    llm: spans.filter((x) => x.kind === 'llm').length,
    tool: callStats.toolCalls,
    skill: callStats.skillCalls,
    bash: spans.filter((x) => x.kind === 'tool' && !isSkillSpan(x) && x.toolCategory === 'shell').length,
    subagent: spans.filter((x) => x.kind === 'subagent').length,
    compact: spans.filter((x) => x.kind === 'compact').length,
    error: spans.filter((x) => x.isError).length,
  };
  const defs: [FilterKey, string, string | null, string][] = [
    ['all', '全部', null, '所有 span'],
    ['llm', 'LLM', 'var(--c-llm)', 'LLM 调用'],
    ['tool', '工具', 'var(--c-other)', '非 Skill 工具调用（不含 Skill）'],
    ['skill', 'Skill', 'var(--c-skill)', '实际 Skill 调用（单独计数）'],
    ['bash', 'Bash', 'var(--c-shell)', 'Bash 调用'],
    ['subagent', '子代理', 'var(--c-agent)', '子代理及其内部 span'],
    ['compact', '压缩', 'var(--c-compact)', '上下文压缩'],
    ['error', '错误', 'var(--c-error)', '出错的 span'],
  ];
  $('chips').innerHTML = defs
    .map(
      ([key, label, color, title]) =>
        `<span class="chip ${state.filter === key ? 'is-active' : ''}" data-filter="${key}" title="${esc(title || '')}">${color ? `<span class="chip-dot" style="background:${color}"></span>` : ''}${label}<span class="count">${counts[key]}</span></span>`
    )
    .join('');
  $('chips').querySelectorAll('.chip').forEach((el) => {
    el.addEventListener('click', () => {
      const key = (el as HTMLElement).dataset.filter;
      state.filter = isFilterKey(key) ? key : 'all';
      renderChips();
      renderTimeline();
    });
  });
}

function matchesFilter(span: Span): boolean {
  switch (state.filter) {
    case 'all': return true;
    case 'llm': return span.kind === 'llm';
    case 'tool': return span.kind === 'tool' && !isSkillSpan(span);
    case 'skill': return isSkillSpan(span);
    case 'bash': return span.kind === 'tool' && !isSkillSpan(span) && span.toolCategory === 'shell';
    case 'subagent': return span.kind === 'subagent' || state.subagentDescendants.has(span.id);
    case 'compact': return span.kind === 'compact';
    case 'error': return !!span.isError;
    default: return true;
  }
}

function buildCompression(spans: readonly Span[]): CompressionState {
  const iv = spans
    .filter((s) => s.durationMs > 0 && s.kind !== 'turn' && s.kind !== 'compact')
    .map((s): [number, number] => [s.startTs, s.endTs])
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  const PAD = 1500;
  for (const [a, b] of iv) {
    if (!merged.length || a > merged[merged.length - 1][1] + PAD) merged.push([a, b]);
    else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
  }
  let prefix = 0;
  const segs: CompressionSeg[] = merged.map(([a, b]) => {
    const seg = { start: a, end: b, prefix, dur: b - a };
    prefix += b - a;
    return seg;
  });
  const gaps: CompressionGap[] = [];
  for (let i = 1; i < segs.length; i++) {
    gaps.push({ start: segs[i - 1].end, end: segs[i].start, ms: segs[i].start - segs[i - 1].end, at: segs[i].prefix });
  }
  return { segs, gaps, total: Math.max(1, prefix) };
}

function totalMs(): number {
  if (!state.session) return 1;
  if (!state.collapse) return Math.max(1000, state.session.endTs - state.session.startTs);
  return state.compression.total;
}

function rel(ts: number): number {
  const s = state.session;
  if (!s) return 0;
  if (!state.collapse) return ts - s.startTs;
  const segs = state.compression.segs;
  if (!segs.length) return 0;
  if (ts <= segs[0].start) return 0;
  let lo = 0;
  let hi = segs.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].start <= ts) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const g = segs[idx];
  return g.prefix + Math.min(ts, g.end) - g.start;
}

function zoomBy(factor: number): void {
  if (!state.session) return;
  const v = state.viewRange;
  const total = totalMs();
  const center = (v.start + v.end) / 2;
  const half = Math.max(250, ((v.end - v.start) / 2) / factor);
  let start = center - half;
  let end = center + half;
  if (start < 0) { end += -start; start = 0; }
  if (end > total) { start -= end - total; end = total; }
  state.viewRange = { start: Math.max(0, start), end: Math.min(total, end) };
  state.zoom = total / Math.max(1, state.viewRange.end - state.viewRange.start);
  renderTimeline();
}

function niceStep(raw: number): number {
  const steps = [100, 250, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
  for (const s of steps) if (s >= raw) return s;
  return 3600000;
}

function spanSubline(sp: Span): string {
  if (sp.kind === 'llm') {
    const t: Partial<Tokens> = sp.tokens || {};
    return `${sp.detail?.stopReason || '—'} · prompt ${fmtTok((t.input || 0) + (t.cache_read || 0) + (t.cache_write || 0))}`;
  }
  if (sp.kind === 'tool') return `${sp.detail?.category || ''} · ${sp.detail?.input || ''}`;
  return '';
}

function renderTimeline(): void {
  const s = state.session;
  if (!s) return;
  const wrap = $('timeline-wrap');
  const tl = $('timeline');
  const labelW = window.innerWidth <= 1279 ? 220 : 320;
  const avail = Math.max(400, wrap.clientWidth - labelW - 2);
  const view = state.viewRange;
  const total = totalMs();
  const range = Math.max(1, view.end - view.start);
  const trackW = Math.max(avail, Math.round(avail * state.zoom));
  const pxPerMs = trackW / range;
  const xOf = (ts: number): number => (rel(ts) - view.start) * pxPerMs;

  $('zoom-label').textContent = `${Math.round(state.zoom * 100)}%`;
  tl.style.width = `${labelW + trackW}px`;
  tl.innerHTML = '';

  // axis
  const axis = document.createElement('div');
  axis.className = 'tl-axis';
  const axisNote = state.collapse
    ? `活跃 ${fmtDur(total)} · 实际 ${fmtClock(s.startTs)} → ${fmtHM(s.endTs)}（空闲已折叠）`
    : `${fmtClock(s.startTs)} 起 · 全程 ${fmtDur(s.endTs - s.startTs)}`;
  axis.innerHTML = `<div class="tl-label" style="width:${labelW}px">${esc(axisNote)}</div><div class="tl-track" style="width:${trackW}px"></div>`;
  const track = axis.querySelector('.tl-track') as HTMLElement;
  const tickStep = niceStep(range / Math.max(4, Math.floor(trackW / 110)));
  const firstTick = Math.ceil(view.start / tickStep) * tickStep;
  const tickOffset = (firstTick - view.start) * pxPerMs;
  for (let t = firstTick; t <= view.end; t += tickStep) {
    const tick = document.createElement('div');
    tick.className = 'tl-tick' + (t % (tickStep * 5) === 0 ? ' major' : '');
    tick.style.left = `${(t - view.start) * pxPerMs}px`;
    tick.textContent = `+${fmtDur(t)}`;
    track.appendChild(tick);
  }
  if (state.collapse) {
    const gaps = state.compression.gaps.filter((g) => g.ms >= 5000 && g.at >= view.start && g.at <= view.end).sort((a, b) => b.ms - a.ms);
    const placed: number[] = [];
    for (const g of gaps) {
      if (placed.length >= 10) break;
      const x = (g.at - view.start) * pxPerMs;
      if (placed.some((px) => Math.abs(px - x) < 150)) continue;
      placed.push(x);
      const mark = document.createElement('div');
      mark.className = 'tl-gap-label';
      mark.style.left = `${x}px`;
      mark.textContent = `⏸ ${fmtDur(g.ms)}`;
      mark.dataset.tip = `<div class="tip-title">空闲 ${esc(fmtDur(g.ms))}</div><div class="tip-row"><span class="tip-k">区间</span><span class="tip-v">${esc(fmtClock(g.start))} → ${esc(fmtClock(g.end))}</span></div>`;
      track.appendChild(mark);
    }
  }
  tl.appendChild(axis);

  const gridStyle = `--tick-px:${Math.max(4, tickStep * pxPerMs)}px;background-position-x:${tickOffset}px`;

  // rows
  const spans = s.spans
    .filter(matchesFilter)
    .sort((a, b) => (a.startTs !== b.startTs ? a.startTs - b.startTs : (a.depth || 0) - (b.depth || 0)));

  if (!spans.length) {
    const ph = document.createElement('div');
    ph.className = 'placeholder';
    ph.textContent = '没有符合筛选条件的 span';
    tl.appendChild(ph);
    return;
  }

  for (const sp of spans) {
    const row = document.createElement('div');
    const depth = Math.min(sp.depth || 0, 6);
    row.className = `tl-row kind-${sp.kind}` + (sp.id === state.selectedId ? ' is-selected' : '') + (sp.isError ? ' is-error' : '');
    row.dataset.id = sp.id;
    row.style.setProperty('--depth', String(depth));

    const x1 = xOf(sp.startTs);
    const x2 = xOf(sp.endTs);
    const intersects = x2 >= 0 && x1 <= trackW;
    if (!intersects) row.classList.add('is-dim');

    const label = document.createElement('div');
    label.className = 'tl-label';
    label.style.width = `${labelW}px`;
    const icon = ICONS[sp.kind] || '·';
    const dur = sp.durationMs != null ? fmtDur(sp.durationMs) : '';
    const tok = sp.tokens ? fmtTok((sp.tokens.input || 0) + (sp.tokens.cache_read || 0) + (sp.tokens.cache_write || 0)) : '';
    const sub = spanSubline(sp);
    label.innerHTML =
      `<span class="tl-ico">${icon}</span>` +
      `<span class="tl-text"><span class="tl-name">${esc(sp.label || sp.name)}</span>${sub ? `<span class="tl-sub">${esc(sub)}</span>` : ''}</span>` +
      `<span class="tl-meta"><span class="tl-dur">${esc(dur)}</span><span class="tl-tok">${esc(tok)}</span></span>`;
    row.appendChild(label);

    const tr = document.createElement('div');
    tr.className = 'tl-track';
    tr.style.width = `${trackW}px`;
    const grid = document.createElement('div');
    grid.className = 'tl-grid';
    grid.style.cssText = gridStyle;
    tr.appendChild(grid);

    if (intersects) {
      const bar = document.createElement('div');
      let cls = `tl-bar ${sp.kind}`;
      if (sp.kind === 'tool') cls += ` ${sp.toolCategory || 'other'}`;
      bar.className = cls;
      bar.style.left = `${Math.max(0, x1)}px`;
      bar.style.width = `${Math.max(2, Math.min(Math.max(2, x2 - x1), trackW))}px`;
      tr.appendChild(bar);
    }
    row.appendChild(tr);

    row.dataset.tip = `<div class="tip-title">${esc(sp.name)}</div><div class="tip-row"><span class="tip-k">时间</span><span class="tip-v">${esc(fmtClock(sp.startTs))} → ${esc(fmtClock(sp.endTs))}</span></div><div class="tip-row"><span class="tip-k">耗时</span><span class="tip-v">${esc(fmtDur(sp.durationMs))}</span></div>${tok ? `<div class="tip-row"><span class="tip-k">prompt</span><span class="tip-v">${esc(tok)}</span></div>` : ''}`;
    row.addEventListener('click', () => selectSpan(sp.id));
    if (sp.kind === 'turn') {
      row.addEventListener('dblclick', (e) => {
        e.preventDefault();
        const a = rel(sp.startTs);
        const b = Math.max(rel(sp.endTs), a + 500);
        state.viewRange = { start: a, end: b };
        state.zoom = total / Math.max(1, b - a);
        renderTimeline();
      });
    }
    tl.appendChild(row);
  }

  const legend = document.createElement('div');
  legend.className = 'tl-legend';
  legend.innerHTML =
    [
      ['var(--c-llm)', 'LLM 调用'],
      ['var(--c-shell)', 'Bash'],
      ['var(--c-read)', '读文件'],
      ['var(--c-edit)', '改文件'],
      ['var(--c-search)', '搜索'],
      ['var(--c-agent)', '子代理'],
      ['var(--c-compact)', '压缩'],
      ['var(--c-error)', '错误（红框）'],
    ]
      .map(([c, t]) => `<span><i class="legend-dot" style="background:${c}"></i>${t}</span>`)
      .join('') + '<span>双击 Turn 行聚焦该轮 · 点击行看详情</span>';
  tl.appendChild(legend);
}

function scrollToSelectedRow(): void {
  const selectedId = state.selectedId;
  if (!selectedId) return;
  requestAnimationFrame(() => {
    const el = document.querySelector(`.tl-row[data-id="${CSS.escape(selectedId)}"]`);
    if (el) el.scrollIntoView({ block: 'nearest' });
  });
}

// ---------------------------------------------------------------- detail

interface SelectSpanOpts {
  silent?: boolean;
}

function selectSpan(id: string | null | undefined, opts: SelectSpanOpts = {}): void {
  const selId = id ?? null;
  state.selectedId = selId;
  document.querySelectorAll('.tl-row').forEach((r) => r.classList.toggle('is-selected', (r as HTMLElement).dataset.id === selId));
  document.querySelectorAll('.cm-row').forEach((r) => r.classList.toggle('is-selected', (r as HTMLElement).dataset.id === selId));
  document.querySelectorAll('.ctx-bar-group').forEach((g) => g.classList.toggle('is-selected', (g as HTMLElement).dataset.id === selId));
  const panel = $('detail');
  if (!selId || !state.spanById.has(selId)) {
    panel.classList.add('hidden');
    if (!opts.silent) syncHash();
    return;
  }
  const sp = state.spanById.get(selId);
  if (!sp) return;
  panel.classList.remove('hidden');
  $('detail-title').textContent = sp.label || sp.name;
  $('detail-body').innerHTML = renderDetail(sp);
  if (!opts.silent) {
    if (state.view === 'trace') scrollToSelectedRow();
    syncHash();
  }
}

type KvRow = readonly [unknown, unknown, unknown?];

function kv(rows: readonly (KvRow | false | null | undefined)[]): string {
  return `<div class="kv">${rows
    .filter((r): r is KvRow => Boolean(r && r[1] !== undefined && r[1] !== null && r[1] !== ''))
    .map(([k, v, mono]) => `<div class="k">${esc(k)}</div><div class="v ${mono ? 'mono' : ''}">${String(v)}</div>`)
    .join('')}</div>`;
}

function tokTable(t: Tokens | null | undefined): string {
  if (!t) return '';
  const prompt = (t.input || 0) + (t.cache_read || 0) + (t.cache_write || 0);
  const total = prompt + (t.output || 0);
  const row = (label: string, n: number, color: string): string =>
    `<tr><td><span class="sw" style="background:${color}"></span>${label}</td><td>${fmtTok(n)}</td><td class="muted" style="width:52px">${fmtPct(n, total)}</td></tr>`;
  return `
    <table class="tok-table">
      ${row('input（新增）', t.input, 'var(--tok-input)')}
      ${row('cache read', t.cache_read, 'var(--tok-cache-read)')}
      ${row('cache write', t.cache_write, 'var(--tok-cache-write)')}
      ${row('output', t.output, 'var(--tok-output)')}
      ${t.reasoning ? `<tr><td class="muted">↳ thinking</td><td>${fmtTok(t.reasoning)}</td><td class="muted">${fmtPct(t.reasoning, total)}</td></tr>` : ''}
      <tr class="total"><td>prompt 大小</td><td>${fmtTok(prompt)}</td><td class="muted">${fmtTok(total)}</td></tr>
    </table>
    <div class="mini-bar">
      <i style="width:${pct(t.input, total)}%;background:var(--tok-input)"></i>
      <i style="width:${pct(t.cache_read, total)}%;background:var(--tok-cache-read)"></i>
      <i style="width:${pct(t.cache_write, total)}%;background:var(--tok-cache-write)"></i>
      <i style="width:${pct(t.output, total)}%;background:var(--tok-output)"></i>
    </div>`;
}

interface CollapsibleOpts {
  cls?: string;
}

function collapsibleBlock(title: string, text: string | null | undefined, opts: CollapsibleOpts = {}): string {
  if (!text) return '';
  const cls = opts.cls || '';
  const len = text.length;
  return `<div class="dsec">
    <div class="dsec-title">${esc(title)}<span class="right"><span class="block-meta">${len.toLocaleString()} 字符</span> <button class="btn small" data-toggle>展开全部</button></span></div>
    <pre class="block ${cls}">${esc(text)}</pre>
  </div>`;
}

function renderDetail(sp: Span): string {
  const d: SpanDetail = sp.detail || {};
  const turnOf = (idx: number | null): Turn | undefined => (idx == null ? undefined : state.session?.turns[idx]);
  const badges: string[] = [`<span class="badge accent">${esc(sp.kind)}</span>`];
  if (sp.kind === 'tool') badges.push(`<span class="badge">${esc(sp.toolCategory || 'other')}</span>`);
  if (sp.isError) badges.push(`<span class="badge err">error</span>`);
  if (sp.kind === 'subagent') badges.push(`<span class="badge accent">subagent</span>`);
  badges.push(`<span class="badge">${esc(fmtClock(sp.startTs))} → ${esc(fmtClock(sp.endTs))}</span>`);

  const t: Partial<Tokens> = sp.tokens || {};
  const kpi3: [string, string][] = sp.kind === 'llm'
    ? [['耗时', fmtDur(sp.durationMs)], ['prompt', fmtTok((t.input || 0) + (t.cache_read || 0) + (t.cache_write || 0))], ['output', fmtTok(t.output)]]
    : sp.kind === 'tool'
      ? [['耗时', fmtDur(sp.durationMs)], ['状态', sp.isError ? '失败' : '成功'], ['分类', d.category || '—']]
      : sp.kind === 'subagent'
        ? [['耗时', fmtDur(sp.durationMs)], ['LLM', String(d.llmCalls ?? 0)], ['工具', String(d.toolCalls ?? 0)]]
        : [['耗时', fmtDur(sp.durationMs)], ['LLM', String(turnOf(sp.turnIndex)?.llmCount ?? 0)], ['工具', String(turnOf(sp.turnIndex)?.toolCount ?? 0)]];

  let html = `<div class="badges">${badges.join('')}</div>`;
  html += `<div class="detail-kpis">${kpi3.map(([k, v]) => `<div class="detail-kpi"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`).join('')}</div>`;

  if (sp.kind === 'turn') {
    html += collapsibleBlock('Prompt', d.prompt || '', { cls: 'prompt' });
    html += `<div class="dsec"><div class="dsec-title">本轮 tokens</div>${tokTable(turnOf(sp.turnIndex)?.tokens)}</div>`;
    html += `<div class="dsec"><div class="dsec-title">元数据</div>${kv([
      ['prompt 长度', `${(d.promptLength ?? 0).toLocaleString()} 字符`],
      ['promptId', esc(d.promptId || '—'), true],
      ['类型', esc(d.kind)],
    ])}</div>`;
    return html;
  }

  if (sp.kind === 'llm') {
    html += `<div class="dsec"><div class="dsec-title">Token 构成</div>${tokTable(sp.tokens)}</div>`;
    html += `<div class="dsec"><div class="dsec-title">请求</div>${kv([
      ['model', esc(d.model || '—'), true],
      ['querySource', esc(d.querySource || '—'), true],
      ['stop_reason', esc(d.stopReason || '—'), true],
      ['effort', esc(d.effort || '—')],
      ['max_tokens', d.maxTokens ? String(d.maxTokens) : '—'],
      ['betas', d.betas && d.betas.length ? `<span title="${esc(d.betas.join(', '))}">${d.betas.length} 个${d.betas.some((b) => /context-1m/.test(b)) ? ' · 含 context-1m' : ''}</span>` : '—'],
      ['thinking 时长', d.thinkingMs ? fmtDur(d.thinkingMs) : '—'],
      ['requestId', `${esc(d.requestId || '—')} <button class="btn small" data-copy="${esc(d.requestId || '')}">复制</button>`, true],
    ])}</div>`;
    // 输入：这次请求新增的消息（api-request.tail -> api-request-blob）
    const it = d.inputTail;
    if (it && (it.messages.length || it.missing)) {
      html += `<div class="dsec"><div class="dsec-title">输入 · 本次调用新增的消息<span class="right"><span class="block-meta">${it.messages.length} 条${it.missing ? ` · ${it.missing} 条 blob 未落盘` : ''}</span></span></div></div>`;
      for (const msg of it.messages) {
        const text = msg.blocks
          .map((b) => {
            const tag = b.type === 'tool_use' ? `tool_use · ${b.name || '?'}` : b.type === 'tool_result' && b.isError ? 'tool_result · error' : b.type;
            const cut = b.chars > (b.preview || '').length ? ` · 仅显示前 ${(b.preview || '').length} 字符` : '';
            return `[${tag} · ${b.chars.toLocaleString()} 字符${cut}]\n${b.preview || ''}`;
          })
          .join('\n\n');
        html += collapsibleBlock(`${msg.role} · ${msg.chars.toLocaleString()} 字符`, text, { cls: 'input' });
      }
    }

    // 输出
    if (d.thinking) html += collapsibleBlock('Thinking', d.thinking);
    if (d.texts) html += collapsibleBlock('输出文本', d.texts);
    else html += `<div class="dsec"><div class="dsec-title">输出文本<span class="right"><span class="block-meta">无</span></span></div><div class="placeholder">这次调用没有文本输出${d.toolUses ? `，只产出了 ${d.toolUses} 个工具调用` : ''}。</div></div>`;

    // 这次调用发出的工具调用
    const tuIds = Array.isArray(d.toolUseIds) ? d.toolUseIds : [];
    if (tuIds.length) {
      const prefix = sp.id.includes(':') ? `${sp.id.split(':')[0]}:` : '';
      const bySpanId = new Map(state.session?.spans.map((x) => [x.id, x]) || []);
      const toolSpans = tuIds.map((id) => bySpanId.get(`${prefix}tool-${id}`)).filter((x): x is Span => Boolean(x));
      html += `<div class="dsec"><div class="dsec-title">工具调用<span class="right"><span class="block-meta">${toolSpans.length} 个</span></span></div><div class="cm-list">${toolSpans
        .map(
          (t) => `<div class="cm-row" data-select-span="${esc(t.id)}"><div><div class="nm">${esc(t.toolName || t.name)}</div><div class="meta">${esc(t.detail?.input || '')}</div></div><div class="sz">${fmtDur(t.durationMs)}</div></div>`
        )
        .join('')}</div></div>`;
    }
    html += `<div class="detail-actions">
      <button class="btn" data-act="goto-context">在 Context 中查看</button>
      <button class="btn" data-act="goto-content">在 Content Map 中查看</button>
      <button class="btn" data-act="goto-trace">在 Trace 中定位</button>
    </div>`;
    return html;
  }

  if (sp.kind === 'tool') {
    const perm = d.permissionDecision;
    const permText = !perm
      ? '—'
      : typeof perm === 'string'
        ? perm
        : `${String(perm.decision ?? '?')}${perm.source ? ` (${String(perm.source)})` : ''}${perm.reasonType ? ` · ${String(perm.reasonType)}` : ''}`;
    html += `<div class="dsec"><div class="dsec-title">调用</div>${kv([
      ['工具', esc(d.toolName || '—'), true],
      ['tool_use_id', esc(d.toolUseId || '—'), true],
      ['权限决策', esc(permText)],
      ['入参大小', d.inputChars ? `${d.inputChars.toLocaleString()} 字符` : '—'],
      ['输出大小', d.outputChars ? `${d.outputChars.toLocaleString()} 字符` : '—'],
    ])}</div>`;
    if (d.input) html += `<div class="dsec"><div class="dsec-title">入参摘要</div><pre class="block">${esc(d.input)}</pre></div>`;
    if (d.inputFull) html += collapsibleBlock('入参（JSON）', d.inputFull);
    if (d.output) html += collapsibleBlock(d.isError ? '输出（错误）' : '输出', d.output, { cls: d.isError ? 'err' : '' });
    if (d.stderr) html += collapsibleBlock('stderr', d.stderr, { cls: 'err' });
    html += `<div class="detail-actions"><button class="btn" data-act="goto-trace">在 Trace 中定位</button><button class="btn" data-act="goto-content">在 Content Map 中查看</button></div>`;
    return html;
  }

  if (sp.kind === 'subagent') {
    html += `<div class="dsec"><div class="dsec-title">子代理</div>${kv([
      ['agentId', esc(d.agentId || '—'), true],
      ['类型', esc(d.agentType || '—')],
      ['名称', esc(d.name || '—')],
      ['描述', esc(d.description || '—')],
      ['model', esc(d.model || '—'), true],
      ['spawnDepth', esc(d.spawnDepth ?? '—')],
      ['transcript', esc(d.transcript || '—'), true],
    ])}</div>`;
    html += `<div class="dsec"><div class="dsec-title">Tokens</div>${tokTable(d.tokens)}</div>`;
    return html;
  }

  if (sp.kind === 'compact') {
    html += `<div class="dsec"><div class="dsec-title">Compaction 元数据</div><pre class="block">${esc(JSON.stringify(d, null, 2))}</pre></div>`;
    return html;
  }
  return html;
}

// ---------------------------------------------------------------- context view

function buildContextData(): void {
  const s = state.session;
  if (!s) return;
  const llmSpans = s.spans
    .filter((x) => x.kind === 'llm' && !x.id.includes(':'))
    .sort((a, b) => a.startTs - b.startTs);
  const series: ContextSeriesItem[] = llmSpans.map((sp, i) => {
    const t: Partial<Tokens> = sp.tokens || {};
    const input = t.input || 0;
    const cacheRead = t.cache_read || 0;
    const cacheWrite = t.cache_write || 0;
    return {
      spanId: sp.id,
      index: i,
      ts: sp.startTs,
      model: sp.detail?.model || 'unknown',
      input,
      cacheRead,
      cacheWrite,
      prompt: input + cacheRead + cacheWrite,
      output: t.output || 0,
      reasoning: t.reasoning || 0,
      durationMs: sp.durationMs,
      stopReason: sp.detail?.stopReason,
      betas: sp.detail?.betas || [],
    };
  });
  let limit = 200000;
  const betas = series.flatMap((x) => x.betas || []);
  if (betas.some((b) => /context-1m/.test(b))) limit = 1000000;
  const maxPrompt = series.reduce((a, x) => Math.max(a, x.prompt), 0);
  if (maxPrompt > limit) limit = Math.ceil((maxPrompt * 1.08) / 10000) * 10000;
  state.ctx.series = series;
  state.ctx.limit = limit;
  state.ctx.compacts = s.spans.filter((x) => x.kind === 'compact').sort((a, b) => a.startTs - b.startTs);
  if (!state.ctx.selected || !series.some((x) => x.spanId === state.ctx.selected)) {
    const peak = series.reduce<ContextSeriesItem | null>((a, x) => (x.prompt > (a?.prompt || -1) ? x : a), null);
    state.ctx.selected = peak ? peak.spanId : null;
  }
  state.dirty.context = false;
}

function renderContextMetrics(): void {
  const { series, limit, compacts } = state.ctx;
  if (!series.length) {
    $('ctx-metrics').innerHTML = '';
    return;
  }
  const peak = series.reduce((a, x) => (x.prompt > a.prompt ? x : a), series[0]);
  const sumPrompt = series.reduce((a, x) => a + x.prompt, 0);
  const sumCacheRead = series.reduce((a, x) => a + x.cacheRead, 0);
  const avgPrompt = sumPrompt / series.length;
  const compactInfo = compacts.length
    ? compacts.map((c) => `${fmtTok(c.detail?.preTokens || 0)}→${fmtTok(c.detail?.postTokens || 0)}`).join(', ')
    : '无';
  const cards = [
    { k: '上下文峰值', v: fmtTok(peak.prompt), s: `第 ${peak.index + 1} 次调用 · ${pct(peak.prompt, limit).toFixed(0)}% / ${fmtTok(limit)}` },
    { k: '压缩次数', v: compacts.length, s: compactInfo },
    { k: '缓存命中率', v: sumPrompt ? `${((sumCacheRead / sumPrompt) * 100).toFixed(1)}%` : '—', s: `cache read ${fmtTok(sumCacheRead)}` },
    { k: '平均 prompt', v: fmtTok(avgPrompt), s: `${series.length} 次主会话调用` },
  ];
  $('ctx-metrics').innerHTML = cards
    .map((c) => `<div class="metric"><div class="metric-k">${esc(c.k)}</div><div class="metric-v">${esc(c.v)}</div><div class="metric-s">${esc(c.s)}</div></div>`)
    .join('');
}

function renderContextChart(): void {
  const wrap = $('ctx-chart');
  const { series, limit, compacts } = state.ctx;
  if (!series.length) {
    wrap.innerHTML = `<div class="placeholder">这个会话没有主会话 LLM 调用</div>`;
    $('ctx-legend').innerHTML = '';
    return;
  }
  const W = Math.max(480, wrap.clientWidth - 4);
  const H = 300;
  const m = { l: 54, r: 16, t: 20, b: 28 };
  const plotW = W - m.l - m.r;
  const plotH = H - m.t - m.b;
  const n = series.length;
  const step = plotW / n;
  const barW = Math.max(2, Math.min(22, step * 0.62));
  const maxPrompt = series.reduce((a, x) => Math.max(a, x.prompt), 0);
  const yMax = Math.min(limit, Math.max(200000, Math.ceil((maxPrompt * 1.25) / 50000) * 50000));
  const y = (v: number): number => m.t + plotH * (1 - Math.min(1, v / yMax));
  const x = (i: number): number => m.l + i * step + (step - barW) / 2;

  let svg = `<svg class="ctx-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="上下文增长">`;

  // grid + y labels
  for (let k = 0; k <= 4; k++) {
    const v = (yMax * k) / 4;
    const yy = y(v);
    svg += `<line class="ctx-grid-line" x1="${m.l}" x2="${W - m.r}" y1="${yy}" y2="${yy}"></line>`;
    svg += `<text class="ctx-axis-text" x="${m.l - 6}" y="${yy + 4}" text-anchor="end">${fmtTok(v)}</text>`;
  }
  // x labels
  const every = Math.max(1, Math.ceil(n / 8));
  for (let i = 0; i < n; i += every) {
    svg += `<text class="ctx-axis-text" x="${m.l + i * step + step / 2}" y="${H - 8}" text-anchor="middle">#${i + 1}</text>`;
  }
  // limit / reference lines
  if (limit > 200000 && yMax > 200000) {
    const yw = y(200000);
    svg += `<line class="ctx-warn-line" x1="${m.l}" x2="${W - m.r}" y1="${yw}" y2="${yw}"></line>`;
    svg += `<text class="ctx-axis-text" x="${W - m.r}" y="${yw - 4}" text-anchor="end" style="fill:var(--ctx-warn)">200k</text>`;
  }
  if (limit <= yMax) {
    const yl = y(limit);
    svg += `<line class="ctx-limit-line" x1="${m.l}" x2="${W - m.r}" y1="${yl}" y2="${yl}"></line>`;
    svg += `<text class="ctx-axis-text" x="${W - m.r}" y="${yl - 4}" text-anchor="end" style="fill:var(--ctx-limit)">上限 ${fmtTok(limit)}</text>`;
  } else {
    svg += `<text class="ctx-axis-text" x="${W - m.r}" y="${m.t - 6}" text-anchor="end" style="fill:var(--ctx-limit)">模型上限 ${fmtTok(limit)}（超出视口）</text>`;
  }

  // compaction bands
  for (const c of compacts) {
    const i = series.findIndex((s) => s.ts >= c.startTs);
    if (i < 0) continue;
    const cx = m.l + i * step;
    svg += `<rect class="ctx-compact-band" x="${cx - 4}" y="${m.t}" width="8" height="${plotH}"></rect>`;
    const label = `⇲ ${fmtTok(c.detail?.preTokens || 0)}→${fmtTok(c.detail?.postTokens || 0)}`;
    const tx = Math.min(cx + 8, W - m.r - 110);
    svg += `<text class="ctx-compact-flag" x="${tx}" y="${m.t - 6}">${esc(label)}</text>`;
  }

  // bars
  for (const s of series) {
    const bx = x(s.index);
    let yy = m.t + plotH;
    const h1 = (s.cacheRead / yMax) * plotH;
    const h2 = (s.cacheWrite / yMax) * plotH;
    const h3 = (s.input / yMax) * plotH;
    const sel = state.ctx.selected === s.spanId ? ' is-selected' : '';
    svg += `<g class="ctx-bar-group${sel}" data-id="${esc(s.spanId)}">`;
    svg += `<rect class="hit" x="${m.l + s.index * step}" y="${m.t}" width="${step}" height="${plotH}"></rect>`;
    if (h1 > 0) { svg += `<rect class="ctx-bar-rect" x="${bx}" y="${yy - h1}" width="${barW}" height="${h1}" fill="var(--tok-cache-read)"></rect>`; yy -= h1; }
    if (h2 > 0) { svg += `<rect class="ctx-bar-rect" x="${bx}" y="${yy - h2}" width="${barW}" height="${h2}" fill="var(--tok-cache-write)"></rect>`; yy -= h2; }
    if (h3 > 0) { svg += `<rect class="ctx-bar-rect" x="${bx}" y="${yy - h3}" width="${barW}" height="${h3}" fill="var(--tok-input)"></rect>`; yy -= h3; }
    svg += `</g>`;
  }

  // peak label
  const peak = series.reduce((a, x) => (x.prompt > a.prompt ? x : a), series[0]);
  const px = Math.min(Math.max(m.l, x(peak.index) + barW / 2), W - m.r - 60);
  svg += `<text class="ctx-peak-label" x="${px}" y="${Math.max(m.t + 10, y(peak.prompt) - 8)}" text-anchor="${peak.index > n * 0.8 ? 'end' : 'start'}">峰值 ${fmtTok(peak.prompt)} · ${pct(peak.prompt, limit).toFixed(0)}%</text>`;

  svg += `</svg>`;
  wrap.innerHTML = svg;

  $('ctx-chart-note').textContent = `${n} 次主会话调用 · 上限 ${fmtTok(limit)} · 点击柱子查看该次构成`;

  // interactions
  wrap.querySelectorAll('.ctx-bar-group').forEach((g) => {
    const s = series.find((x) => x.spanId === (g as HTMLElement).dataset.id);
    if (!s) return;
    g.addEventListener('click', () => {
      state.ctx.selected = s.spanId;
      selectSpan(s.spanId);
      renderContextChart();
      renderContextCompose();
      renderContextSide();
    });
    g.addEventListener('mousemove', (e) => {
      showTip(
        `<div class="tip-title">调用 #${s.index + 1} · ${esc(fmtClock(s.ts))} · ${esc(s.model)}</div>` +
          `<div class="tip-row"><span class="tip-k">prompt</span><span class="tip-v">${fmtTok(s.prompt)} (${pct(s.prompt, limit).toFixed(0)}% / ${fmtTok(limit)})</span></div>` +
          `<div class="tip-row"><span class="tip-k"><i class="sw" style="background:var(--tok-cache-read)"></i>cache read</span><span class="tip-v">${fmtTok(s.cacheRead)}</span></div>` +
          `<div class="tip-row"><span class="tip-k"><i class="sw" style="background:var(--tok-cache-write)"></i>cache write</span><span class="tip-v">${fmtTok(s.cacheWrite)}</span></div>` +
          `<div class="tip-row"><span class="tip-k"><i class="sw" style="background:var(--tok-input)"></i>input 新增</span><span class="tip-v">${fmtTok(s.input)}</span></div>` +
          `<div class="tip-row"><span class="tip-k">output</span><span class="tip-v">${fmtTok(s.output)}（thinking ${fmtTok(s.reasoning)}）</span></div>` +
          `<div class="tip-row"><span class="tip-k">耗时 / stop</span><span class="tip-v">${fmtDur(s.durationMs)} · ${esc(s.stopReason || '—')}</span></div>` +
          `<div class="tip-hint">点击查看这一次的构成</div>`,
        g
      );
    });
    g.addEventListener('mouseleave', () => hideTip());
  });

  $('ctx-legend').innerHTML = [
    ['var(--tok-cache-read)', 'cache read（命中缓存）'],
    ['var(--tok-cache-write)', 'cache write（写入缓存）'],
    ['var(--tok-input)', 'input（新增）'],
    ['var(--ctx-limit)', '上限'],
    ['var(--c-compact)', '压缩事件'],
  ]
    .map(([c, t]) => `<span><i class="legend-dot" style="background:${c}"></i>${t}</span>`)
    .join('');
}

interface StackSeg {
  label: string;
  short?: string;
  value: number;
  color: string;
  est?: boolean;
}

function stackbar(segs: StackSeg[], total: number): string {
  const visible = segs.filter((s) => s.value > 0);
  return `<div class="stackbar">${visible
    .map((s) => {
      const p = total ? (s.value / total) * 100 : 0;
      return `<div class="stackbar-seg ${s.est ? 'est' : ''}" style="width:${p}%;background:${s.color}" title="${esc(s.label)} ${s.est ? '≈' : ''}${fmtTok(s.value)} (${p.toFixed(1)}%)">${p > 7 ? `<span class="lbl">${esc(s.short || s.label)}</span>` : ''}</div>`;
    })
    .join('')}</div>`;
}

function cumulativeContent(ts: number): { byCat: Record<string, number>; total: number } {
  const idx = state.session?.contentIndex || [];
  const byCat: Record<string, number> = {};
  let total = 0;
  for (const it of idx) {
    if (it.ts != null && it.ts > ts) continue;
    const key = it.category === 'tool_result' ? `tool_result:${it.subcategory || 'other'}` : it.category;
    byCat[key] = (byCat[key] || 0) + (it.chars || 0);
    total += it.chars || 0;
  }
  return { byCat, total };
}

function renderContextCompose(): void {
  const el = $('ctx-compose');
  const { series } = state.ctx;
  const spanId = state.ctx.selected;
  const item = series.find((x) => x.spanId === spanId);
  if (!item) {
    el.innerHTML = `<div class="placeholder">点击上方任意柱子，查看那一次调用的上下文构成</div>`;
    return;
  }
  const shape = state.session?.contextShape ?? null;
  const promptTotal = item.prompt;
  const { byCat, total: convChars } = cumulativeContent(item.ts);

  const sysEst = shape ? shape.systemChars / 4 : 0;
  const toolsEst = shape ? shape.toolsChars / 4 : 0;
  const convEst = convChars / 4;
  const estTotal = sysEst + toolsEst + convEst;

  let html = `<div class="panel-head"><span class="title">调用 #${item.index + 1} 的构成</span><span class="panel-note">${esc(fmtClock(item.ts))} · ${esc(item.model)}</span></div><div class="panel-body">`;

  if (!shape) {
    html += `<div class="placeholder">这个会话没有记录请求形状（api-request-shape），无法估算系统提示与工具定义。</div>`;
  }

  // layer 1: prompt total scaled by estimated proportions
  const scale = estTotal > 0 ? promptTotal / estTotal : 0;
  const seg1 = [
    { label: '系统提示', short: 'sys', value: sysEst * scale, color: 'var(--c-system)', est: true },
    { label: '工具定义', short: 'tools', value: toolsEst * scale, color: 'var(--c-tools)', est: true },
    { label: '对话消息', short: 'messages', value: convEst * scale, color: 'var(--tok-cache-read)', est: true },
  ];
  html += `<div class="dsec-title">prompt ${fmtTok(promptTotal)} <span class="badge est">估算比例</span></div>`;
  html += stackbar(seg1, promptTotal);
  html += `<div class="stackbar-cap"><span>精确：cache read ${fmtTok(item.cacheRead)} · cache write ${fmtTok(item.cacheWrite)} · input ${fmtTok(item.input)}</span><span>${fmtTok(promptTotal)}</span></div>`;

  // layer 2: conversation breakdown
  const convScale = convChars > 0 ? convEst * scale : 0;
  const seg2: StackSeg[] = [];
  const rows: { label: string; color: string; chars: number; est: number; cat: string }[] = [];
  for (const [key, chars] of Object.entries(byCat)) {
    const [cat, sub] = key.split(':');
    const est = (chars / 4) * (convChars ? (convEst * scale) / (convChars / 4) : 0);
    const color = cat === 'tool_result' ? TOOL_COLOR[sub] || TOOL_COLOR.other : CAT_COLOR[cat] || 'var(--c-other)';
    const label = cat === 'tool_result' ? `工具输出 · ${TOOL_LABEL[sub] || sub || '其他'}` : CAT_LABEL[cat] || cat;
    seg2.push({ label, short: label.replace('工具输出 · ', ''), value: est, color, est: true });
    rows.push({ label, color, chars, est, cat });
  }
  seg2.sort((a, b) => b.value - a.value);
  rows.sort((a, b) => b.chars - a.chars);
  html += `<div class="dsec-title" style="margin-top:12px">对话消息 ${fmtEst(convChars / 4)} <span class="badge est">≈ 字符数 ÷ 4</span></div>`;
  if (convChars) html += stackbar(seg2, convScale || 1);
  html += `<table class="tbl" style="margin-top:8px"><thead><tr><th>类别</th><th class="r">字符</th><th class="r">≈tokens</th><th style="width:110px">占比</th><th class="r">%</th></tr></thead><tbody>`;
  for (const r of rows) {
    const p = pct(r.chars, convChars);
    html += `<tr><td><span class="sw" style="background:${r.color}"></span>${esc(r.label)}</td><td class="r">${r.chars.toLocaleString()}</td><td class="r">${fmtEst(r.est)}</td><td><div class="tbl-bar"><i style="width:${p.toFixed(1)}%;background:${r.color}"></i></div></td><td class="r">${p.toFixed(1)}%</td></tr>`;
  }
  html += `</tbody></table>`;
  html += `<div class="tbl-foot">精确值来自 transcript 的 usage 字段；≈ 表示按字符数 ÷ 4 估算，用于相对比较。对话消息为该次调用之前累计的内容。</div>`;
  html += `</div>`;
  el.innerHTML = html;
}

function renderContextSide(): void {
  const el = $('ctx-side');
  const { series, selected } = state.ctx;
  const item = series.find((x) => x.spanId === selected);
  const shape = state.session?.contextShape ?? null;
  const calls = series.length;
  let html = `<div class="panel-head"><span class="title">固定开销</span><span class="panel-note">每次调用都要付的成本</span></div><div class="panel-body">`;
  if (!shape) {
    html += `<div class="placeholder">无 shape 数据</div>`;
  } else {
    const sysTok = Math.ceil(shape.systemChars / 4);
    const toolsTok = Math.ceil(shape.toolsChars / 4);
    html += `<div class="fixed-row"><span class="name">系统提示</span><span class="val">${shape.systemChars.toLocaleString()} 字符 ≈ ${fmtTok(sysTok)} tokens · ${shape.systemBlocks.length} block</span></div>`;
    html += `<div class="fixed-row"><span class="name">工具定义</span><span class="val">${shape.toolsChars.toLocaleString()} 字符 ≈ ${fmtTok(toolsTok)} tokens · ${shape.toolsCount} 个工具</span></div>`;
    const maxTool = Math.max(1, ...shape.tools.map((t) => t.chars));
    html += `<div style="margin:6px 0 4px">${shape.tools
      .slice()
      .sort((a, b) => b.chars - a.chars)
      .slice(0, 6)
      .map((t) => `<div class="tool-bar-row"><span class="nm" title="${esc(t.name)}">${esc(t.name)}</span><span class="bar"><i style="width:${((t.chars / maxTool) * 100).toFixed(1)}%"></i></span><span class="n">${fmtTok(t.chars)}</span></div>`)
      .join('')}</div>`;
    const perCall = sysTok + toolsTok;
    html += `<div class="fixed-row"><span class="name">合计</span><span class="val">≈ ${fmtTok(perCall)} tokens / 次 × ${calls} 次 = ${fmtTok(perCall * calls)} tokens</span></div>`;
  }
  if (item) {
    const sp = state.spanById.get(item.spanId);
    const d: SpanDetail = sp?.detail || {};
    html += `<div class="dsec-title" style="margin-top:14px">本次调用</div>${kv([
      ['model', esc(d.model || item.model), true],
      ['querySource', esc(d.querySource || '—'), true],
      ['stop_reason', esc(d.stopReason || '—'), true],
      ['effort', esc(d.effort || '—')],
      ['max_tokens', d.maxTokens ? String(d.maxTokens) : '—'],
      ['requestId', esc(d.requestId || '—'), true],
    ])}`;
    html += `<div class="detail-actions"><button class="btn" data-act="goto-trace">在 Trace 中查看这次调用</button></div>`;
  }
  html += `</div>`;
  el.innerHTML = html;
}

// ---------------------------------------------------------------- content map

interface CategoryBuild {
  key: string;
  label: string;
  color: string;
  chars: number;
  children: Map<string, ContentLeaf>;
  items: Session['contentIndex'];
}

function buildContentData(): void {
  const s = state.session;
  if (!s) return;
  const idx = s.contentIndex || [];
  const cats = new Map<string, CategoryBuild>();
  for (const it of idx) {
    if (!it.chars) continue;
    const key = it.agentId ? 'subagent' : it.category;
    let c = cats.get(key);
    if (!c) {
      c = { key, label: CAT_LABEL[key] || key, color: CAT_COLOR[key] || 'var(--c-other)', chars: 0, children: new Map(), items: [] };
      cats.set(key, c);
    }
    c.chars += it.chars;
    c.items.push(it);
    if (key === 'tool_result') {
      const sub = it.subcategory || 'other';
      let ch = c.children.get(sub);
      if (!ch) {
        ch = { key: sub, label: TOOL_LABEL[sub] || sub, color: TOOL_COLOR[sub] || TOOL_COLOR.other, chars: 0 };
        c.children.set(sub, ch);
      }
      ch.chars += it.chars;
    } else if (key === 'subagent') {
      const sub = it.category;
      let ch = c.children.get(sub);
      if (!ch) {
        ch = { key: sub, label: CAT_LABEL[sub] || sub, color: CAT_COLOR[sub] || 'var(--c-other)', chars: 0 };
        c.children.set(sub, ch);
      }
      ch.chars += it.chars;
    }
  }
  const total = [...cats.values()].reduce((a, c) => a + c.chars, 0);
  const categories: ContentCategoryNode[] = [...cats.values()].map((c) => ({
    ...c,
    tokens: Math.ceil(c.chars / 4),
    pct: pct(c.chars, total),
    children: [...c.children.values()].map((ch) => ({ ...ch, tokens: Math.ceil(ch.chars / 4) })).sort((a, b) => b.chars - a.chars),
    items: c.items.slice().sort((a, b) => b.chars - a.chars),
  }));
  categories.sort((a, b) => b.chars - a.chars);
  state.cm.data = { total, tokens: Math.ceil(total / 4), categories, itemCount: idx.length };
}

function renderContentAll(): void {
  if (!state.cm.data) buildContentData();
  const note = $('cm-scope-note');
  if (note) {
    const subs = state.session?.subagents || [];
    note.textContent = subs.length ? `含 ${subs.length} 个子代理（子代理内容单列）` : '仅主会话';
  }
  renderContentMetrics();
  renderContentBody();
}

function renderContentMetrics(): void {
  const d = state.cm.data;
  if (!d) return;
  const top = d.categories[0];
  const get = (k: string): number => d.categories.find((c) => c.key === k)?.chars || 0;
  const subCat = d.categories.find((c) => c.key === 'subagent');
  const subOut = subCat ? subCat.children.find((ch) => ch.key === 'tool_result')?.chars || 0 : 0;
  const outChars = get('tool_result') + subOut;
  const inChars = get('user') + get('tool_use') + get('text') + get('thinking') + (subCat ? subCat.chars - subOut : 0);
  const cards = [
    { k: '内容总量', v: fmtTok(d.total), s: `字符 ≈ ${fmtTok(d.tokens)} tokens` },
    { k: '最大类别', v: top ? top.label : '—', s: top ? `${top.pct.toFixed(1)}% · ${fmtTok(top.chars)} 字符` : '' },
    { k: '输出 / 输入比', v: inChars ? `${(outChars / inChars).toFixed(1)}×` : '—', s: `工具输出 ${fmtTok(outChars)} / 其余 ${fmtTok(inChars)}` },
    { k: '内容条目', v: d.itemCount, s: '去重后的消息 / 工具输出 / 思考' },
  ];
  $('cm-metrics').innerHTML = cards
    .map((c) => `<div class="metric"><div class="metric-k">${esc(c.k)}</div><div class="metric-v">${esc(c.v)}</div><div class="metric-s">${esc(c.s)}</div></div>`)
    .join('');
}

function renderContentBody(): void {
  const d = state.cm.data;
  const host = $('cm-treemap');
  if (!d || !d.categories.length) {
    host.innerHTML = `<div class="placeholder">没有内容快照</div>`;
    $('cm-list').innerHTML = '';
    return;
  }
  if (state.cm.mode === 'bars') renderContentBars(host);
  else renderTreemap(host);
  renderContentFixed();
  renderContentSide();
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface TreemapInput<T> {
  key: string;
  value: number;
  ref: T;
}

type TreemapArea<T> = TreemapInput<T> & { area: number };
type TreemapCell<T> = TreemapArea<T> & Rect;

function squarify<T>(items: readonly TreemapInput<T>[], x: number, y: number, w: number, h: number): TreemapCell<T>[] {
  const total = items.reduce((a, b) => a + b.value, 0);
  if (!total || w <= 0 || h <= 0) return [];
  const scale = (w * h) / total;
  const areas: TreemapArea<T>[] = items.map((it) => ({ ...it, area: it.value * scale }));
  const out: TreemapCell<T>[] = [];
  let rect: Rect = { x, y, w, h };
  const worst = (row: TreemapArea<T>[], side: number): number => {
    const sum = row.reduce((a, b) => a + b.area, 0);
    const max = Math.max(...row.map((r) => r.area));
    const min = Math.min(...row.map((r) => r.area));
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  };
  const layoutRow = (row: TreemapArea<T>[]): void => {
    const sum = row.reduce((a, b) => a + b.area, 0);
    if (rect.w >= rect.h) {
      const cw = sum / rect.h;
      let cy = rect.y;
      for (const r of row) {
        const ch = r.area / cw;
        out.push({ ...r, x: rect.x, y: cy, w: cw, h: ch });
        cy += ch;
      }
      rect = { x: rect.x + cw, y: rect.y, w: rect.w - cw, h: rect.h };
    } else {
      const ch = sum / rect.w;
      let cx = rect.x;
      for (const r of row) {
        const cw = r.area / ch;
        out.push({ ...r, x: cx, y: rect.y, w: cw, h: ch });
        cx += cw;
      }
      rect = { x: rect.x, y: rect.y + ch, w: rect.w, h: rect.h - ch };
    }
  };
  const remaining = areas.slice();
  let current: TreemapArea<T>[] = [];
  while (remaining.length) {
    const it = remaining[0];
    const side = Math.min(rect.w, rect.h);
    if (!current.length || worst([...current, it], side) <= worst(current, side)) {
      current.push(it);
      remaining.shift();
    } else {
      layoutRow(current);
      current = [];
    }
  }
  if (current.length) layoutRow(current);
  return out;
}

function renderTreemap(host: HTMLElement): void {
  const d = state.cm.data;
  if (!d) return;
  const W = Math.max(320, host.clientWidth);
  const H = Math.max(280, host.clientHeight || 460);
  host.innerHTML = '';
  const cells = squarify(d.categories.map((c) => ({ key: c.key, value: c.chars, ref: c })), 0, 0, W, H);

  const mkCell = (c: ContentCategoryNode, rect: Rect, isSub: boolean): HTMLElement => {
    const el = document.createElement('div');
    el.className = 'cm-cell' + (state.cm.category === (isSub ? c.key : c.key) && !isSub ? ' is-active' : '');
    el.style.cssText = `left:${rect.x}px;top:${rect.y}px;width:${rect.w}px;height:${rect.h}px;background:color-mix(in srgb, ${c.color} 18%, transparent);border-color:color-mix(in srgb, ${c.color} 45%, transparent)`;
    if (rect.w > 74 && rect.h > 34) {
      el.innerHTML =
        `<div class="cm-cell-label">${esc(c.label)}</div>` +
        (rect.h > 50 ? `<div class="cm-cell-val">${fmtTok(c.chars)} · ${pct(c.chars, d.total).toFixed(1)}%</div>` : '');
    }
    el.dataset.tip = `<div class="tip-title">${esc(c.label)}</div><div class="tip-row"><span class="tip-k">字符</span><span class="tip-v">${c.chars.toLocaleString()}</span></div><div class="tip-row"><span class="tip-k">≈tokens</span><span class="tip-v">${fmtEst(c.tokens)}</span></div><div class="tip-row"><span class="tip-k">占比</span><span class="tip-v">${pct(c.chars, d.total).toFixed(1)}%</span></div><div class="tip-hint">点击查看这一类内容的明细</div>`;
    el.addEventListener('click', () => {
      state.cm.category = isSub ? null : c.key;
      if (isSub) state.cm.category = state.cm.category || null;
      state.cm.selected = c.key;
      renderContentBody();
    });
    return el;
  };

  for (const cell of cells) {
    host.appendChild(mkCell(cell.ref, cell, false));
    const c = cell.ref;
    if (c.children && c.children.length > 1 && cell.w > 120 && cell.h > 84) {
      const pad = 4;
      const subRect = { x: cell.x + pad, y: cell.y + 44, w: cell.w - pad * 2, h: cell.h - 44 - pad };
      const subCells = squarify(c.children.map((ch) => ({ key: ch.key, value: ch.chars, ref: ch })), 0, 0, subRect.w, subRect.h);
      for (const sc of subCells) {
        const ch = sc.ref;
        const el = document.createElement('div');
        el.className = 'cm-cell';
        el.style.cssText = `left:${subRect.x + sc.x}px;top:${subRect.y + sc.y}px;width:${sc.w}px;height:${sc.h}px;background:color-mix(in srgb, ${ch.color} 20%, transparent);border-color:color-mix(in srgb, ${ch.color} 45%, transparent);padding:3px 5px`;
        if (sc.w > 60 && sc.h > 24) el.innerHTML = `<div class="cm-cell-sub">${esc(ch.label)} · ${fmtTok(ch.chars)}</div>`;
        el.dataset.tip = `<div class="tip-title">${esc(c.label)} · ${esc(ch.label)}</div><div class="tip-row"><span class="tip-k">字符</span><span class="tip-v">${ch.chars.toLocaleString()}</span></div><div class="tip-row"><span class="tip-k">≈tokens</span><span class="tip-v">${fmtEst(ch.tokens)}</span></div>`;
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          state.cm.category = c.key;
          renderContentBody();
        });
        host.appendChild(el);
      }
    }
  }
}

function renderContentBars(host: HTMLElement): void {
  const d = state.cm.data;
  if (!d) return;
  const max = d.categories[0]?.chars || 1;
  host.className = 'cm-treemap';
  host.innerHTML = `<div class="cm-bars">${d.categories
    .map((c) => {
      const branches: { label: string; chars: number; color: string }[] =
        c.children && c.children.length ? c.children : [{ label: c.label, chars: c.chars, color: c.color }];
      const segs = branches
        .map((ch) => `<i style="width:${((ch.chars / c.chars) * 100).toFixed(1)}%;background:${ch.color}" title="${esc(ch.label)} ${fmtTok(ch.chars)}"></i>`)
        .join('');
      return `<div class="cm-bar-row" data-cat="${esc(c.key)}">
        <div class="cm-bar-name"><span class="sw" style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${c.color}"></span>${esc(c.label)}</div>
        <div class="cm-bar-track" style="width:${((c.chars / max) * 100).toFixed(1)}%">${segs}</div>
        <div class="cm-bar-val">${fmtTok(c.chars)} · ${c.pct.toFixed(1)}%</div>
      </div>`;
    })
    .join('')}</div>`;
  host.querySelectorAll('.cm-bar-row').forEach((row) => {
    row.addEventListener('click', () => {
      state.cm.category = (row as HTMLElement).dataset.cat || null;
      renderContentBody();
    });
  });
}

function renderContentFixed(): void {
  const s = state.session;
  if (!s) return;
  const shape = s.contextShape;
  const calls = state.ctx.series.length || s.spans.filter((x) => x.kind === 'llm' && !x.id.includes(':')).length;
  const el = $('cm-fixed');
  if (!shape) {
    el.innerHTML = '';
    return;
  }
  const sysTok = Math.ceil(shape.systemChars / 4);
  const toolsTok = Math.ceil(shape.toolsChars / 4);
  el.innerHTML = `<div class="panel"><div class="panel-head"><span class="title">固定开销（区 B）</span><span class="panel-note">每次调用都会重复发送</span></div>
    <div class="panel-body"><div class="cm-fixed-grid">
      <div class="cm-fixed-card"><div class="k">系统提示</div><div class="v">≈${fmtTok(sysTok)}</div><div class="s">${shape.systemChars.toLocaleString()} 字符 · ${shape.systemBlocks.length} block</div></div>
      <div class="cm-fixed-card"><div class="k">工具定义</div><div class="v">≈${fmtTok(toolsTok)}</div><div class="s">${shape.toolsChars.toLocaleString()} 字符 · ${shape.toolsCount} 个工具</div></div>
    </div>
    <div class="tbl-foot">每次调用都要付 ≈${fmtTok(sysTok + toolsTok)} tokens；× ${calls} 次调用 = 累计 ≈${fmtTok((sysTok + toolsTok) * calls)} tokens。</div>
    </div></div>`;
}

function renderContentSide(): void {
  const d = state.cm.data;
  if (!d) return;
  const head = $('cm-detail-head');
  const list = $('cm-list');
  const cat = d.categories.find((c) => c.key === state.cm.category) || null;
  if (!cat) {
    head.innerHTML = `<div class="t">全部内容</div><div class="s">点击左侧色块查看某一类的明细</div>`;
    list.innerHTML = '';
    return;
  }
  head.innerHTML = `<div class="t"><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${cat.color}"></span>${esc(cat.label)}</div>
    <div class="s">${cat.chars.toLocaleString()} 字符 · ≈${fmtTok(cat.tokens)} tokens · ${cat.pct.toFixed(1)}% · ${cat.items.length} 条</div>`;
  list.innerHTML = cat.items
    .slice(0, 80)
    .map(
      (it) => `<div class="cm-row" data-id="${esc(it.spanId || '')}">
        <div><div class="nm">${esc(it.label || '—')}</div><div class="meta">${esc(fmtClock(it.ts))}${it.agentName ? ` · ⛓ ${esc(it.agentName)}` : ''}${it.subcategory ? ` · ${esc(it.subcategory === 'task' ? '任务说明' : TOOL_LABEL[it.subcategory] || it.subcategory)}` : ''}</div></div>
        <div class="sz">${fmtTok(it.chars)}<br><span style="color:var(--text-dim)">≈${fmtTok(Math.ceil(it.chars / 4))}</span></div>
      </div>`
    )
    .join('');
  list.querySelectorAll('.cm-row').forEach((row) => {
    row.addEventListener('click', () => {
      const id = (row as HTMLElement).dataset.id;
      if (id && state.spanById.has(id)) selectSpan(id);
    });
  });
}

// ---------------------------------------------------------------- go

boot();
