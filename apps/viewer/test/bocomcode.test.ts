import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseBocomcodeSession } from '../lib/bocomcode.ts';
import type { CallStats } from '../public/types.ts';

const byToolMap = (stats: CallStats): Record<string, number> => Object.fromEntries(stats.byTool.map((x) => [x.name, x.count]));

function setupDb(dir: string): void {
  const db = new DatabaseSync(path.join(dir, 'bocom-agent.db'));
  db.exec(`
    create table session_v2 (
      id text primary key, parent_id text, directory text, title text, version text, agent text, model text, cost real,
      tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer,
      time_created integer, time_updated integer
    );
    create table session_message (
      id text, session_id text, type text, seq integer, time_created integer, time_updated integer, data text
    );
    create table session_part (
      session_id text, message_id text, ordinal integer, type text, call_id text,
      time_created integer, time_updated integer, data text
    );
  `);
  const addSession = db.prepare(
    'insert into session_v2 values (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)'
  );
  addSession.run('main', null, '/tmp/project', 'Main session', '1.0', 'build', JSON.stringify({ id: 'model-x', providerID: 'p' }), 0, 1000, 2000);
  addSession.run('child', 'main', '/tmp/project', 'Child session', '1.0', 'explore', JSON.stringify({ id: 'model-x', providerID: 'p' }), 0, 1100, 1500);
  addSession.run('empty', null, '/tmp/project', 'Empty session', '1.0', 'build', JSON.stringify({ id: 'model-x', providerID: 'p' }), 0, 3000, 3000);

  const addMsg = db.prepare('insert into session_message values (?, ?, ?, ?, ?, ?, ?)');
  const addPart = db.prepare('insert into session_part values (?, ?, ?, ?, ?, ?, ?, ?)');
  const user = (id: string, sid: string, seq: number, ts: number, text: string) => addMsg.run(id, sid, 'user', seq, ts, ts, JSON.stringify({ text }));
  const assistant = (id: string, sid: string, seq: number, ts: number, endTs: number) =>
    addMsg.run(
      id,
      sid,
      'assistant',
      seq,
      ts,
      endTs,
      JSON.stringify({ model: { id: 'model-x' }, tokens: { input: 10, output: 5 }, time: { created: ts, completed: endTs }, finish: 'stop' })
    );
  const part = (sid: string, msgId: string, ordinal: number, callId: string, name: string | undefined, input: Record<string, unknown> = {}) =>
    addPart.run(
      sid,
      msgId,
      ordinal,
      'tool',
      callId,
      null,
      null,
      JSON.stringify({
        id: callId,
        ...(name === undefined ? {} : { name }),
        state: { status: 'completed', input, content: 'ok' },
        time: { created: 1000 + ordinal, completed: 1001 + ordinal },
      })
    );

  user('m-user', 'main', 1, 1000, 'do task');
  assistant('m-asst', 'main', 2, 1010, 1020);
  part('main', 'm-asst', 0, 'main-1', 'Skill', { skill: 'demo' });
  part('main', 'm-asst', 1, 'main-2', 'Read', { path: 'a.txt' });
  part('main', 'm-asst', 2, 'main-3', 'Read', { path: 'b.txt' });
  part('main', 'm-asst', 3, 'main-4', 'Bash', { command: 'ls' });
  part('main', 'm-asst', 4, 'main-5', 'Edit', { path: 'a.txt' });
  part('main', 'm-asst', 5, 'main-6', 'Grep', { pattern: 'needle' });
  part('main', 'm-asst', 6, 'main-7', undefined, { orphan: true });

  user('c-user', 'child', 1, 1100, 'sub task');
  assistant('c-asst', 'child', 2, 1110, 1120);
  part('child', 'c-asst', 0, 'child-1', 'Skill', { skill: 'sub' });
  part('child', 'c-asst', 1, 'child-2', 'Read', { path: 'c.txt' });
  part('child', 'c-asst', 2, 'child-3', 'Bash', { command: 'pwd' });
  part('child', 'c-asst', 3, 'child-4', 'Write', { path: 'd.txt' });
  part('child', 'c-asst', 4, 'child-5', 'Grep', { pattern: 'subneedle' });

  user('e-user', 'empty', 1, 3000, 'hello without tools');
  db.close();
}

test('OpenCode (bocomcode): Skill + multiple tools + subagent + unknown tool name', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlens-bocomcode-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setupDb(dir);

  const session = parseBocomcodeSession(dir, 'main');
  assert.ok(session);
  assert.equal(session.subagents.length, 1);
  assert.equal(session.stats.subagents, 1);
  assert.deepEqual(session.callStats, {
    toolCalls: 10,
    skillCalls: 2,
    allCalls: 12,
    byTool: [
      { name: 'Read', count: 3 },
      { name: 'Bash', count: 2 },
      { name: 'Grep', count: 2 },
      { name: 'Edit', count: 1 },
      { name: 'Write', count: 1 },
      { name: 'unknown', count: 1 },
    ],
  });
  assert.equal(session.stats.llmCalls, 2);
  assert.equal(session.stats.toolCalls, 10);
  assert.equal(session.stats.skillCalls, 2);
  assert.equal(session.stats.allCalls, 12);
  assert.deepEqual(byToolMap(session.callStats), { Read: 3, Bash: 2, Grep: 2, Edit: 1, Write: 1, unknown: 1 });

  const toolSpans = session.spans.filter((s) => s.kind === 'tool');
  assert.equal(toolSpans.length, 12);
  assert.equal(session.callStats.allCalls, toolSpans.length);
  assert.equal(session.callStats.byTool.some((x) => x.name === 'Skill'), false);
  assert.equal(toolSpans.filter((s) => s.toolName === 'Skill').length, 2);
  assert.equal(session.spans.find((s) => s.id === 'tool-main-7')?.toolName, 'unknown');
  assert.equal(session.turns[0].toolCount, 10);
  assert.equal(session.turns[0].skillCount, 2);
});

test('OpenCode (bocomcode): session with no tool calls yields zero stats', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlens-bocomcode-empty-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setupDb(dir);

  const session = parseBocomcodeSession(dir, 'empty');
  assert.ok(session);
  assert.equal(session.subagents.length, 0);
  assert.deepEqual(session.callStats, { toolCalls: 0, skillCalls: 0, allCalls: 0, byTool: [] });
  assert.equal(session.stats.toolCalls, 0);
  assert.equal(session.stats.skillCalls, 0);
  assert.equal(session.stats.allCalls, 0);
  assert.equal(session.turns[0].toolCount, 0);
  assert.equal(session.turns[0].skillCount, 0);
});
