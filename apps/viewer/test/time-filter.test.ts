import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  TIME_RANGE_LABELS,
  TIME_RANGE_OPTIONS,
  TIME_RANGE_STORAGE_KEY,
  filterSessionsByTimeRange,
  getTimeRangeBounds,
  isTimeRangePreset,
  localDayStart,
  matchesTimeRange,
  parseStartedAt,
  readStoredTimeRange,
  sessionTimeMs,
  writeStoredTimeRange,
} from '../public/time-filter.ts';
import type { StorageLike, TimeRangePreset } from '../public/time-filter.ts';

const local = (y: number, m: number, d: number, h = 0, min = 0, s = 0, ms = 0): Date =>
  new Date(y, m - 1, d, h, min, s, ms);

const at = (d: Date): { startedAt: string } => ({ startedAt: d.toISOString() });

test('preset metadata and validation', () => {
  assert.deepEqual(
    TIME_RANGE_OPTIONS.map((x) => [x.key, x.label, x.days]),
    [
      ['all', '全部', null],
      ['today', '今天', 1],
      ['7d', '近 7 天', 7],
      ['30d', '近 30 天', 30],
    ]
  );
  assert.deepEqual(TIME_RANGE_LABELS, { all: '全部', today: '今天', '7d': '近 7 天', '30d': '近 30 天' });
  for (const key of ['all', 'today', '7d', '30d']) assert.equal(isTimeRangePreset(key), true);
  for (const bad of ['', 'week', '30', null, undefined, 7]) assert.equal(isTimeRangePreset(bad), false);
});

test('today: local calendar day, start inclusive and next midnight exclusive', () => {
  const now = local(2026, 12, 25, 15, 30);
  const bounds = getTimeRangeBounds('today', now);
  assert.ok(bounds);
  assert.equal(bounds.start, local(2026, 12, 25).getTime());
  assert.equal(bounds.end, local(2026, 12, 26).getTime());
  assert.equal(localDayStart(now), bounds.start);

  assert.equal(matchesTimeRange(at(local(2026, 12, 25, 0, 0, 0, 0)), 'today', now), true);
  assert.equal(matchesTimeRange(at(local(2026, 12, 25, 23, 59, 59, 999)), 'today', now), true);
  assert.equal(matchesTimeRange(at(local(2026, 12, 24, 23, 59, 59, 999)), 'today', now), false);
  assert.equal(matchesTimeRange(at(local(2026, 12, 26, 0, 0, 0, 0)), 'today', now), false);
});

test('7d: today plus previous 6 local days; exactly 7 days ago is excluded', () => {
  const now = local(2026, 12, 25, 15, 30);
  const bounds = getTimeRangeBounds('7d', now);
  assert.ok(bounds);
  assert.equal(bounds.start, local(2026, 12, 19).getTime());
  assert.equal(bounds.end, local(2026, 12, 26).getTime());

  assert.equal(matchesTimeRange(at(local(2026, 12, 19, 0, 0, 0, 0)), '7d', now), true);
  assert.equal(matchesTimeRange(at(local(2026, 12, 18, 23, 59, 59, 999)), '7d', now), false);
  assert.equal(matchesTimeRange(at(local(2026, 12, 18, 15, 30)), '7d', now), false); // exactly 7 days earlier
  assert.equal(matchesTimeRange(at(local(2026, 12, 25, 15, 30)), '7d', now), true);
});

test('30d: today plus previous 29 local days; exactly 30 days ago is excluded', () => {
  const now = local(2026, 12, 25, 15, 30);
  const bounds = getTimeRangeBounds('30d', now);
  assert.ok(bounds);
  assert.equal(bounds.start, local(2026, 11, 26).getTime());
  assert.equal(bounds.end, local(2026, 12, 26).getTime());

  assert.equal(matchesTimeRange(at(local(2026, 11, 26, 0, 0, 0, 0)), '30d', now), true);
  assert.equal(matchesTimeRange(at(local(2026, 11, 25, 23, 59, 59, 999)), '30d', now), false);
  assert.equal(matchesTimeRange(at(local(2026, 11, 25, 15, 30)), '30d', now), false); // exactly 30 days earlier
});

test('cross-month, cross-year and leap-year boundaries', () => {
  const yearStart = local(2026, 1, 3, 10, 0);
  assert.equal(getTimeRangeBounds('7d', yearStart)?.start, local(2025, 12, 28).getTime());
  assert.equal(getTimeRangeBounds('30d', yearStart)?.start, local(2025, 12, 5).getTime());

  const marchStart = local(2026, 3, 1, 10, 0);
  assert.equal(getTimeRangeBounds('7d', marchStart)?.start, local(2026, 2, 23).getTime());
  assert.equal(getTimeRangeBounds('30d', marchStart)?.start, local(2026, 1, 31).getTime());

  const leapMarchStart = local(2024, 3, 1, 10, 0);
  assert.equal(getTimeRangeBounds('7d', leapMarchStart)?.start, local(2024, 2, 24).getTime());
  assert.equal(getTimeRangeBounds('30d', leapMarchStart)?.start, local(2024, 2, 1).getTime());
  assert.equal(matchesTimeRange(at(local(2024, 2, 29, 23, 59, 59, 999)), '7d', leapMarchStart), true);
  assert.equal(matchesTimeRange(at(local(2024, 2, 23, 23, 59, 59, 999)), '7d', leapMarchStart), false);
});

test('all keeps every session; unknown/invalid times are excluded only by active ranges', () => {
  const now = local(2026, 12, 25, 15, 30);
  assert.equal(getTimeRangeBounds('all', now), null);
  const sessions = [
    { id: 'missing', startedAt: undefined },
    { id: 'null', startedAt: null },
    { id: 'bad', startedAt: 'not-a-date' },
    { id: 'empty', startedAt: '' },
    { id: 'today', ...at(local(2026, 12, 25, 9, 0)) },
  ];
  assert.deepEqual(
    filterSessionsByTimeRange(sessions, 'all', now).map((x) => x.id),
    ['missing', 'null', 'bad', 'empty', 'today']
  );
  for (const preset of ['today', '7d', '30d'] as const) {
    assert.deepEqual(
      filterSessionsByTimeRange(sessions, preset, now).map((x) => x.id),
      ['today']
    );
  }
  assert.equal(matchesTimeRange({ startedAt: null }, 'all', now), true);
  assert.equal(matchesTimeRange({ startedAt: null }, 'today', now), false);
  assert.equal(parseStartedAt('not-a-date'), null);
  assert.equal(parseStartedAt(''), null);
  assert.equal(sessionTimeMs({ startedAt: undefined }), null);
  assert.equal(sessionTimeMs({ startedAt: '2026-12-25T00:00:00.000Z' }), Date.parse('2026-12-25T00:00:00.000Z'));
});

test('filterSessionsByTimeRange preserves input order and returns a fresh array', () => {
  const now = local(2026, 12, 25, 15, 30);
  const sessions = [
    { id: 'older', ...at(local(2026, 12, 20, 8, 0)) },
    { id: 'today-late', ...at(local(2026, 12, 25, 22, 0)) },
    { id: 'today-early', ...at(local(2026, 12, 25, 1, 0)) },
  ];
  const out = filterSessionsByTimeRange(sessions, 'today', now);
  assert.deepEqual(
    out.map((x) => x.id),
    ['today-late', 'today-early']
  );
  assert.notEqual(out, sessions);
  assert.equal(sessions.length, 3);
});

function runTimezoneProbe(tz: string, body: string): Record<string, unknown> {
  const moduleUrl = new URL('../public/time-filter.ts', import.meta.url).href;
  const code = `
import { getTimeRangeBounds, matchesTimeRange } from ${JSON.stringify(moduleUrl)};
const out = {};
${body}
console.log(JSON.stringify(out));
`;
  const res = spawnSync(process.execPath, ['--input-type=module', '--no-warnings', '--eval', code], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `TZ=${tz} probe failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

test('local timezone determines natural-day boundaries (not UTC dates)', () => {
  const env = `
const now = Date.parse('2026-12-25T15:30:00.000Z'); // 2026-12-25 07:30 PST
const b = getTimeRangeBounds('today', now);
out.bounds = [b.start, b.end];
out.start = matchesTimeRange({ startedAt: '2026-12-25T08:00:00.000Z' }, 'today', now);
out.before = matchesTimeRange({ startedAt: '2026-12-25T07:59:59.999Z' }, 'today', now);
out.endBefore = matchesTimeRange({ startedAt: '2026-12-26T07:59:59.999Z' }, 'today', now);
out.end = matchesTimeRange({ startedAt: '2026-12-26T08:00:00.000Z' }, 'today', now);
out.cross = matchesTimeRange({ startedAt: '2026-12-25T00:30:00.000Z' }, 'today', now);
`;
  const la = runTimezoneProbe('America/Los_Angeles', env);
  assert.deepEqual(la.bounds, [Date.parse('2026-12-25T08:00:00.000Z'), Date.parse('2026-12-26T08:00:00.000Z')]);
  assert.equal(la.start, true);
  assert.equal(la.before, false);
  assert.equal(la.endBefore, true);
  assert.equal(la.end, false);
  assert.equal(la.cross, false); // 2026-12-24 16:30 PST

  const cn = runTimezoneProbe(
    'Asia/Shanghai',
    `
const now = Date.parse('2026-12-25T02:00:00.000Z'); // 2026-12-25 10:00 CST
const b = getTimeRangeBounds('today', now);
out.bounds = [b.start, b.end];
out.start = matchesTimeRange({ startedAt: '2026-12-24T16:00:00.000Z' }, 'today', now);
out.before = matchesTimeRange({ startedAt: '2026-12-24T15:59:59.999Z' }, 'today', now);
out.endBefore = matchesTimeRange({ startedAt: '2026-12-25T15:59:59.999Z' }, 'today', now);
out.end = matchesTimeRange({ startedAt: '2026-12-25T16:00:00.000Z' }, 'today', now);
out.cross = matchesTimeRange({ startedAt: '2026-12-25T00:30:00.000Z' }, 'today', now);
`
  );
  assert.deepEqual(cn.bounds, [Date.parse('2026-12-24T16:00:00.000Z'), Date.parse('2026-12-25T16:00:00.000Z')]);
  assert.equal(cn.start, true);
  assert.equal(cn.before, false);
  assert.equal(cn.endBefore, true);
  assert.equal(cn.end, false);
  assert.equal(cn.cross, true); // 2026-12-25 08:30 CST: same instant is outside LA's day
});

test('localStorage selection: default all, invalid fallback, persistence, unavailable storage safe', () => {
  const makeStorage = (initial?: string): StorageLike & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    if (initial !== undefined) data.set(TIME_RANGE_STORAGE_KEY, initial);
    return {
      data,
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => {
        data.set(key, value);
      },
    };
  };

  assert.equal(readStoredTimeRange(null), 'all');
  assert.equal(readStoredTimeRange(makeStorage()), 'all');
  assert.equal(readStoredTimeRange(makeStorage('bogus')), 'all');
  for (const key of ['all', 'today', '7d', '30d'] as const) {
    assert.equal(readStoredTimeRange(makeStorage(key)), key);
  }

  const storage = makeStorage();
  writeStoredTimeRange(storage, '30d');
  assert.equal(storage.data.get(TIME_RANGE_STORAGE_KEY), '30d');
  assert.equal(readStoredTimeRange(storage), '30d');

  const throwing: StorageLike = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(readStoredTimeRange(throwing), 'all');
  assert.doesNotThrow(() => writeStoredTimeRange(throwing, 'today' satisfies TimeRangePreset));
});
