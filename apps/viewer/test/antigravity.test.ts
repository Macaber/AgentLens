import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseAntigravityConversation } from '../lib/antigravity.ts';
import type { CallStats } from '../public/types.ts';

const byToolMap = (stats: CallStats): Record<string, number> => Object.fromEntries(stats.byTool.map((x) => [x.name, x.count]));

// Minimal protobuf wire encoder for synthetic Antigravity step payloads.
function varint(n: number): Buffer {
  const bytes: number[] = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    bytes.push(b);
  } while (v);
  return Buffer.from(bytes);
}
const fieldVarint = (field: number, value: number): Buffer => Buffer.concat([varint((field << 3) | 0), varint(value)]);
const fieldBytes = (field: number, value: Buffer | string): Buffer => {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  return Buffer.concat([varint((field << 3) | 2), varint(b.length), b]);
};

interface TestCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

function envPayload(ms: number, call?: TestCall): Buffer {
  const ts = Buffer.concat([fieldVarint(1, Math.floor(ms / 1000)), fieldVarint(2, (ms % 1000) * 1_000_000)]);
  const parts = [fieldBytes(1, ts)];
  if (call) {
    const callBuf = Buffer.concat([
      fieldBytes(1, call.id || ''),
      ...(call.name === undefined ? [] : [fieldBytes(2, call.name)]),
      fieldBytes(3, JSON.stringify(call.args || {})),
    ]);
    parts.push(fieldBytes(4, callBuf));
  }
  return Buffer.concat(parts);
}

const userStep = (ms: number, text: string): Buffer => Buffer.concat([fieldVarint(1, 14), fieldBytes(5, envPayload(ms)), fieldBytes(19, fieldBytes(2, text))]);
const toolStep = (ms: number, call: TestCall): Buffer => Buffer.concat([fieldVarint(1, 3), fieldBytes(5, envPayload(ms, call))]);

function writeConversationDb(file: string, steps: Buffer[]): void {
  const db = new DatabaseSync(file);
  db.exec(`
    create table steps (idx integer primary key, step_type integer, status integer, step_payload blob, metadata blob, error_details blob);
    create table gen_metadata (data blob);
  `);
  const ins = db.prepare('insert into steps (idx, step_type, status, step_payload, metadata, error_details) values (?, ?, ?, ?, ?, ?)');
  steps.forEach((payload, idx) => ins.run(idx, 4, null, payload, null, null));
  db.close();
}

test('Antigravity: Skill + multiple tools + subagent + unknown tool name', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlens-antigravity-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mainFile = path.join(dir, 'main.db');
  const childFile = path.join(dir, 'child.db');

  writeConversationDb(mainFile, [
    userStep(1_000_000, 'parent task'),
    toolStep(1_001_000, { id: 'p1', name: 'Skill', args: { skill: 'demo' } }),
    toolStep(1_002_000, { id: 'p2', name: 'view_file', args: { AbsolutePath: 'a.txt' } }),
    toolStep(1_003_000, { id: 'p3', name: 'view_file', args: { AbsolutePath: 'b.txt' } }),
    toolStep(1_004_000, { id: 'p4', name: 'run_command', args: { CommandLine: 'ls' } }),
    toolStep(1_005_000, { id: 'p5', name: 'edit_file', args: { AbsolutePath: 'a.txt' } }),
    toolStep(1_006_000, { id: 'p6', name: 'search_files', args: { Pattern: 'needle' } }),
    toolStep(1_007_000, { id: 'p7', args: { orphan: true } }),
  ]);

  writeConversationDb(childFile, [
    userStep(1_300_000, 'child task'),
    toolStep(1_301_000, { id: 'c1', name: 'Skill', args: { skill: 'sub' } }),
    toolStep(1_302_000, { id: 'c2', name: 'view_file', args: { AbsolutePath: 'c.txt' } }),
    toolStep(1_303_000, { id: 'c3', name: 'run_command', args: { CommandLine: 'pwd' } }),
    toolStep(1_304_000, { id: 'c4', name: 'write_to_file', args: { AbsolutePath: 'd.txt' } }),
    toolStep(1_305_000, { id: 'c5', args: { orphan: true } }),
  ]);

  const session = parseAntigravityConversation(mainFile, {
    conv: { sessionId: 'main-1', title: 'Main conversation', cwd: '/tmp/project' },
    children: [{ sessionId: 'child-1', title: 'Child task', agentName: 'explorer', depth: 1, file: childFile }],
  });

  assert.equal(session.subagents.length, 1);
  assert.equal(session.stats.subagents, 1);
  assert.deepEqual(session.callStats, {
    toolCalls: 10,
    skillCalls: 2,
    allCalls: 12,
    byTool: [
      { name: 'view_file', count: 3 },
      { name: 'run_command', count: 2 },
      { name: 'unknown', count: 2 },
      { name: 'edit_file', count: 1 },
      { name: 'search_files', count: 1 },
      { name: 'write_to_file', count: 1 },
    ],
  });
  assert.equal(session.stats.toolCalls, 10);
  assert.equal(session.stats.skillCalls, 2);
  assert.equal(session.stats.allCalls, 12);
  assert.deepEqual(byToolMap(session.callStats), {
    view_file: 3,
    run_command: 2,
    unknown: 2,
    edit_file: 1,
    search_files: 1,
    write_to_file: 1,
  });

  const toolSpans = session.spans.filter((s) => s.kind === 'tool');
  assert.equal(toolSpans.length, 12);
  assert.equal(session.callStats.allCalls, toolSpans.length);
  assert.equal(session.callStats.byTool.some((x) => x.name === 'Skill'), false);
  assert.equal(toolSpans.filter((s) => s.toolName === 'Skill').length, 2);
  assert.equal(session.spans.find((s) => s.id === 'tool-p7')?.toolName, 'unknown');
  assert.equal(session.spans.find((s) => s.id === 'agent-child-1:tool-c5')?.toolName, 'unknown');
  assert.equal(session.turns[0].toolCount, 10);
  assert.equal(session.turns[0].skillCount, 2);
});

test('Antigravity: conversation with no tool calls yields zero stats', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlens-antigravity-empty-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'empty.db');
  writeConversationDb(file, [userStep(2_000_000, 'just chatting')]);

  const session = parseAntigravityConversation(file, {
    conv: { sessionId: 'empty-1', title: 'Empty conversation', cwd: '/tmp/project' },
    children: [],
  });
  assert.deepEqual(session.callStats, { toolCalls: 0, skillCalls: 0, allCalls: 0, byTool: [] });
  assert.equal(session.stats.toolCalls, 0);
  assert.equal(session.stats.skillCalls, 0);
  assert.equal(session.stats.allCalls, 0);
  assert.equal(session.turns[0].toolCount, 0);
  assert.equal(session.turns[0].skillCount, 0);
});
