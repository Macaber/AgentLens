import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCallStats, computeSpanStats, applyCallStats, syncTurnCallCounts, isSkillSpan, normalizeToolName } from '../public/call-stats.ts';
import type { CallStats, CallStatsSpan, SessionStats } from '../public/types.ts';

const tool = (name: string | null | undefined, extra: Record<string, unknown> = {}): CallStatsSpan => ({
  kind: 'tool',
  toolName: name,
  toolCategory: 'other',
  ...extra,
});
const byToolMap = (stats: CallStats): Record<string, number> => Object.fromEntries(stats.byTool.map((x) => [x.name, x.count]));

test('computeCallStats: Skill is separate and Tool excludes Skill; allCalls is the explicit sum', () => {
  const spans = [
    tool('Skill', { toolCategory: 'skill' }),
    tool('Read', { toolCategory: 'file_read' }),
    tool('Read', { toolCategory: 'file_read' }),
    tool('Bash', { toolCategory: 'shell' }),
    tool('Edit', { toolCategory: 'file_edit' }),
    tool('Grep', { toolCategory: 'search' }),
  ];
  const stats = computeCallStats(spans);
  assert.deepEqual(stats, {
    toolCalls: 5,
    skillCalls: 1,
    allCalls: 6,
    byTool: [
      { name: 'Read', count: 2 },
      { name: 'Bash', count: 1 },
      { name: 'Edit', count: 1 },
      { name: 'Grep', count: 1 },
    ],
  });
  assert.equal(stats.allCalls, stats.toolCalls + stats.skillCalls);
});

test('computeCallStats: missing / blank tool names become one unknown bucket and are never dropped', () => {
  const stats = computeCallStats([
    tool(undefined),
    tool(null),
    tool(''),
    tool('   '),
    tool('Skill', { toolCategory: 'other' }), // name fallback still recognizes Skill
    tool('', { toolCategory: 'skill' }), // category still recognizes Skill
    tool('Read'),
  ]);
  assert.deepEqual(byToolMap(stats), { unknown: 4, Read: 1 });
  assert.equal(stats.toolCalls, 5);
  assert.equal(stats.skillCalls, 2);
  assert.equal(stats.allCalls, 7);
  assert.deepEqual(Object.keys(byToolMap(stats)).sort(), ['Read', 'unknown']);
});

test('computeCallStats: ignores non-tool spans and counts each visible tool span once', () => {
  const spans: CallStatsSpan[] = [
    { kind: 'turn' },
    { kind: 'llm', toolName: 'Bash' },
    { kind: 'subagent', toolName: 'Read' },
    tool('Bash', { id: 'main-1' }),
    tool('Bash', { id: 'subagent-1', parentId: 'agent-1' }),
    tool('Skill', { id: 'subagent-2', parentId: 'agent-1' }),
  ];
  const stats = computeCallStats(spans);
  assert.equal(stats.toolCalls, 2);
  assert.equal(stats.skillCalls, 1);
  assert.equal(stats.allCalls, 3);
  assert.deepEqual(stats.byTool, [{ name: 'Bash', count: 2 }]);
});

test('computeCallStats: empty and non-array inputs are safe', () => {
  for (const input of [[], null, undefined]) {
    assert.deepEqual(computeCallStats(input), { toolCalls: 0, skillCalls: 0, allCalls: 0, byTool: [] });
  }
});

test('normalizeToolName / isSkillSpan helpers', () => {
  assert.equal(normalizeToolName(undefined), 'unknown');
  assert.equal(normalizeToolName('  Read  '), 'Read');
  assert.equal(normalizeToolName({ toolName: 'Bash' }), 'Bash');
  assert.equal(isSkillSpan(tool('Skill')), true);
  assert.equal(isSkillSpan(tool('skill')), true);
  assert.equal(isSkillSpan(tool('Read', { toolCategory: 'skill' })), true);
  assert.equal(isSkillSpan(tool('Read')), false);
  assert.equal(isSkillSpan({ kind: 'llm', toolName: 'Skill' }), false);
});

test('computeSpanStats / applyCallStats / syncTurnCallCounts derive counts from unified spans', () => {
  const spans: CallStatsSpan[] = [
      { kind: 'turn', turnIndex: 0 },
      { kind: 'llm', turnIndex: 0 },
      { kind: 'llm', turnIndex: 0, parentId: 'agent-a' },
      { kind: 'subagent', turnIndex: 0 },
      { ...tool('Read'), turnIndex: 0, id: 't1' },
      { ...tool('Skill', { toolCategory: 'skill' }), turnIndex: 0, id: 't2' },
      { ...tool('Read'), turnIndex: 0, id: 't3', parentId: 'agent-a' },
      { ...tool('Bash'), turnIndex: 0, id: 't4', parentId: 'agent-a', isError: true },
  ];
  const session = {
    stats: { turns: 1, errors: 0 },
    turns: [{ index: 0, toolCount: 99, skillCount: 0 }],
    subagents: [{ id: 'a' }],
    spans,
  };
  const result = applyCallStats(session);
  syncTurnCallCounts(result);
  const stats = result.stats as SessionStats;
  assert.deepEqual(result.callStats, {
    toolCalls: 3,
    skillCalls: 1,
    allCalls: 4,
    byTool: [
      { name: 'Read', count: 2 },
      { name: 'Bash', count: 1 },
    ],
  });
  assert.equal(stats.llmCalls, 2);
  assert.equal(stats.toolCalls, 3);
  assert.equal(stats.skillCalls, 1);
  assert.equal(stats.allCalls, 4);
  assert.equal(stats.toolErrors, 1);
  assert.equal(stats.subagents, 1);
  assert.equal(result.turns[0].toolCount, 3);
  assert.equal(result.turns[0].skillCount, 1);
  assert.deepEqual(computeSpanStats([]), {
    llmCalls: 0,
    subagents: 0,
    toolErrors: 0,
    toolCalls: 0,
    skillCalls: 0,
    allCalls: 0,
    byTool: [],
  });
});
