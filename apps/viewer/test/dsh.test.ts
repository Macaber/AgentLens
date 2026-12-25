import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDshSessionFile } from '../lib/dsh.ts';
import type { CallStats } from '../public/types.ts';

const byToolMap = (stats: CallStats): Record<string, number> => Object.fromEntries(stats.byTool.map((x) => [x.name, x.count]));

function writeJsonl(file: string, entries: unknown[]): void {
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function mainEntries() {
  return [
    { type: 'session', time: 1000, id: 'main', cwd: '/tmp/project', version: 1 },
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'step/start', time: 1010, data: { turn: 1, step: 1 } },
    { type: 'step/end', time: 1020, data: { turn: 1, step: 1 } },
    { type: 'tool/call', time: 1100, data: { turn: 1, step: 1, callId: 'm1', name: 'skill', arguments: '{"skill":"demo"}' } },
    { type: 'tool/call', time: 1110, data: { turn: 1, step: 1, callId: 'm2', name: 'read', arguments: '{"file_path":"a.txt"}' } },
    { type: 'tool/call', time: 1120, data: { turn: 1, step: 1, callId: 'm3', name: 'read', arguments: '{"file_path":"b.txt"}' } },
    { type: 'tool/call', time: 1130, data: { turn: 1, step: 1, callId: 'm4', name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'tool/call', time: 1140, data: { turn: 1, step: 1, callId: 'm5', name: 'edit', arguments: '{"file_path":"a.txt"}' } },
    { type: 'tool/call', time: 1150, data: { turn: 1, step: 1, callId: 'm6', name: 'grep', arguments: '{"pattern":"needle"}' } },
    { type: 'tool/call', time: 1160, data: { turn: 1, step: 1, callId: 'm7', name: 'spawn_agent', arguments: '{"task":"delegate"}' } },
    { type: 'tool/call', time: 1170, data: { turn: 1, step: 1, callId: 'm8', arguments: '{"orphan":true}' } },
    { type: 'turn/end', time: 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

function childEntries() {
  return [
    { type: 'session', time: 1200, id: 'child-1', parentSession: 'main', origin: 'subagent', cwd: '/tmp/project', delegationDepth: 1 },
    { type: 'turn/start', time: 1200, data: { turn: 1 } },
    { type: 'step/start', time: 1210, data: { turn: 1, step: 1 } },
    { type: 'step/end', time: 1220, data: { turn: 1, step: 1 } },
    { type: 'tool/call', time: 1300, data: { turn: 1, step: 1, callId: 'c1', name: 'skill', arguments: '{"skill":"sub"}' } },
    { type: 'tool/call', time: 1310, data: { turn: 1, step: 1, callId: 'c2', name: 'read', arguments: '{"file_path":"c.txt"}' } },
    { type: 'tool/call', time: 1320, data: { turn: 1, step: 1, callId: 'c3', name: 'bash', arguments: '{"command":"pwd"}' } },
    { type: 'tool/call', time: 1330, data: { turn: 1, step: 1, callId: 'c4', name: 'grep', arguments: '{"pattern":"subneedle"}' } },
    { type: 'tool/call', time: 1340, data: { turn: 1, step: 1, callId: 'c5', arguments: '{"orphan":true}' } },
    { type: 'turn/end', time: 1500, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

test('DeepSeek Harness (dsh): Skill + multiple tools + subagent + unknown tool name', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlens-dsh-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mainFile = path.join(dir, 'main.jsonl');
  const childFile = path.join(dir, 'child.jsonl');
  writeJsonl(mainFile, mainEntries());
  writeJsonl(childFile, childEntries());

  const session = parseDshSessionFile(mainFile, { childFiles: [childFile] });
  assert.equal(session.subagents.length, 1);
  assert.equal(session.stats.subagents, 1);
  assert.deepEqual(session.callStats, {
    toolCalls: 11,
    skillCalls: 2,
    allCalls: 13,
    byTool: [
      { name: 'read', count: 3 },
      { name: 'bash', count: 2 },
      { name: 'grep', count: 2 },
      { name: 'unknown', count: 2 },
      { name: 'edit', count: 1 },
      { name: 'spawn_agent', count: 1 },
    ],
  });
  assert.equal(session.stats.llmCalls, 2);
  assert.equal(session.stats.toolCalls, 11);
  assert.equal(session.stats.skillCalls, 2);
  assert.equal(session.stats.allCalls, 13);
  assert.deepEqual(byToolMap(session.callStats), { read: 3, bash: 2, grep: 2, unknown: 2, edit: 1, spawn_agent: 1 });

  const toolSpans = session.spans.filter((s) => s.kind === 'tool');
  assert.equal(toolSpans.length, 13);
  assert.equal(session.callStats.allCalls, toolSpans.length);
  assert.equal(session.callStats.byTool.some((x) => x.name === 'skill'), false);
  assert.equal(toolSpans.filter((s) => s.toolName === 'skill').length, 2);
  assert.equal(session.spans.find((s) => s.id === 'tool-m8')?.toolName, 'unknown');
  assert.equal(session.spans.find((s) => s.id === 'agent-child-1:tool-c5')?.toolName, 'unknown');
  assert.equal(session.turns[0].toolCount, 11);
  assert.equal(session.turns[0].skillCount, 2);
});

test('DeepSeek Harness (dsh): session with no tool calls yields zero stats', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlens-dsh-empty-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'empty.jsonl');
  writeJsonl(file, [
    { type: 'session', time: 1000, id: 'empty', cwd: '/tmp/project', version: 1 },
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'user' }, content: 'hello' } },
    { type: 'turn/end', time: 1100, data: { turn: 1, reason: { kind: 'completed' } } },
  ]);

  const session = parseDshSessionFile(file);
  assert.deepEqual(session.callStats, { toolCalls: 0, skillCalls: 0, allCalls: 0, byTool: [] });
  assert.equal(session.stats.toolCalls, 0);
  assert.equal(session.stats.skillCalls, 0);
  assert.equal(session.stats.allCalls, 0);
  assert.equal(session.turns[0].toolCount, 0);
  assert.equal(session.turns[0].skillCount, 0);
});
