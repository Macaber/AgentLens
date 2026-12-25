// Session list time-range presets shared by the browser viewer and tests.
//
// Boundaries are browser-local calendar days (natural days in the local
// timezone), never UTC date slicing. Session timestamps use the same
// `startedAt` field as the visible list time, sorting and project grouping.

import type { TimeRangePreset } from './types.ts';

export type { TimeRangePreset } from './types.ts';

export interface TimeRangeOption {
  key: TimeRangePreset;
  label: string;
  title: string;
  /** Calendar days included, counting today; null means no restriction. */
  days: number | null;
}

export interface TimeRangeBounds {
  start: number;
  /** Exclusive upper bound: local midnight after the last included day. */
  end: number;
}

export interface TimedSession {
  startedAt?: string | null;
}

/** Minimal localStorage surface so Node tests do not need DOM types. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const TIME_RANGE_STORAGE_KEY = 'agentlens.timeRange';

export const TIME_RANGE_OPTIONS: readonly TimeRangeOption[] = [
  { key: 'all', label: '全部', title: '全部会话（不限制时间）', days: null },
  { key: 'today', label: '今天', title: '今天（本地自然日 00:00 起）', days: 1 },
  { key: '7d', label: '近 7 天', title: '含今天及前 6 个自然日（本地时区）', days: 7 },
  { key: '30d', label: '近 30 天', title: '含今天及前 29 个自然日（本地时区）', days: 30 },
];

export const TIME_RANGE_LABELS: Record<TimeRangePreset, string> = {
  all: '全部',
  today: '今天',
  '7d': '近 7 天',
  '30d': '近 30 天',
};

export function isTimeRangePreset(value: unknown): value is TimeRangePreset {
  return value === 'all' || value === 'today' || value === '7d' || value === '30d';
}

/** Local-calendar midnight at `dayOffset` days from the day containing `now`. */
export function localDayStart(now: Date | number, dayOffset = 0): number {
  const d = now instanceof Date ? now : new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset).getTime();
}

/**
 * Half-open local-day range `[start, end)` for a preset.
 * `today` = today; `7d` = today + previous 6 days; `30d` = today + previous 29 days.
 */
export function getTimeRangeBounds(preset: TimeRangePreset, now: Date | number): TimeRangeBounds | null {
  if (preset === 'all') return null;
  const days = preset === 'today' ? 1 : preset === '7d' ? 7 : 30;
  return {
    start: localDayStart(now, -(days - 1)),
    end: localDayStart(now, 1),
  };
}

/** Parse the same `startedAt` value shown/sorted/grouped in the session list. */
export function parseStartedAt(startedAt: string | null | undefined): number | null {
  if (!startedAt) return null;
  const ms = Date.parse(startedAt);
  return Number.isFinite(ms) ? ms : null;
}

export function sessionTimeMs(session: TimedSession): number | null {
  return parseStartedAt(session.startedAt);
}

export function matchesTimeRange(session: TimedSession, preset: TimeRangePreset, now: Date | number): boolean {
  const bounds = getTimeRangeBounds(preset, now);
  if (!bounds) return true;
  const ts = sessionTimeMs(session);
  if (ts === null) return false;
  return ts >= bounds.start && ts < bounds.end;
}

/**
 * Filter sessions by local-day range.
 * Active ranges exclude sessions with missing/invalid `startedAt`; `all` keeps
 * them so unknown-time sessions are never silently hidden in the default view.
 */
export function filterSessionsByTimeRange<T extends TimedSession>(
  sessions: readonly T[],
  preset: TimeRangePreset,
  now: Date | number
): T[] {
  const bounds = getTimeRangeBounds(preset, now);
  if (!bounds) return [...sessions];
  return sessions.filter((session) => {
    const ts = sessionTimeMs(session);
    return ts !== null && ts >= bounds.start && ts < bounds.end;
  });
}

export function readStoredTimeRange(storage: StorageLike | null | undefined): TimeRangePreset {
  try {
    const value = storage?.getItem(TIME_RANGE_STORAGE_KEY);
    return isTimeRangePreset(value) ? value : 'all';
  } catch {
    return 'all';
  }
}

export function writeStoredTimeRange(storage: StorageLike | null | undefined, preset: TimeRangePreset): void {
  try {
    storage?.setItem(TIME_RANGE_STORAGE_KEY, preset);
  } catch {
    /* localStorage can be unavailable (privacy mode / quota); filter still works for this page. */
  }
}
