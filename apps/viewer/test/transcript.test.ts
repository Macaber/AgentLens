import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSessionFile, toBundle } from '../lib/transcript.ts';
import type { CallStats } from '../public/types.ts';

const iso = (ms: number): string => new Date(ms).toISOString();
const byToolMap = (stats: CallStats): Record<string, number> => Object.fromEntries(stats.byTool.map((x) => [x.name, x.count]));
const toolUse = (id: string, name: string | undefined, input: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'tool_use',
  id,
  ...(name === undefined ? {} : { name }),
  input,
});

function writeJsonl(file: string, entries: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function makeProject(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlens-claude-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Claude Code transcript: Skill + multiple tools + subagent + unknown tool names', (t) => {
  const dir = makeProject(t);
  const sessionId = 'session-with-subagent';
  const mainFile = path.join(dir, `${sessionId}.jsonl`);

  writeJsonl(mainFile, [
    { type: 'user', timestamp: iso(1000), uuid: 'u1', message: { role: 'user', content: 'do the task' } },
    {
      type: 'assistant',
      timestamp: iso(1100),
      requestRef: 'req-main',
      message: {
        id: 'msg-main',
        model: 'claude-test-model',
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [
          toolUse('t1', 'Skill', { skill: 'demo-skill' }),
          toolUse('t2', 'Read', { file_path: 'a.txt' }),
          toolUse('t3', 'Read', { file_path: 'b.txt' }),
          toolUse('t4', 'Bash', { command: 'ls' }),
          toolUse('t5', 'Edit', { file_path: 'a.txt' }),
          toolUse('t6', 'Grep', { pattern: 'needle' }),
          toolUse('t7', undefined, { orphan: true }),
          toolUse('t8', 'Agent', { description: 'spawn', prompt: 'delegate to child1 please' }),
        ],
      },
    },
  ]);

  const subDir = path.join(dir, sessionId, 'subagents');
  writeJsonl(path.join(subDir, 'agent-child1.jsonl'), [
    { type: 'user', timestamp: iso(1200), isMeta: true, message: { role: 'user', content: 'sub task' } },
    {
      type: 'assistant',
      timestamp: iso(1300),
      requestRef: 'req-sub',
      message: {
        id: 'msg-sub',
        model: 'claude-test-model',
        usage: { input_tokens: 3, output_tokens: 2 },
        content: [
          toolUse('s1', 'Skill', { skill: 'sub-skill' }),
          toolUse('s2', 'Read', { file_path: 'c.txt' }),
          toolUse('s3', 'Bash', { command: 'pwd' }),
          toolUse('s4', 'Grep', { pattern: 'subneedle' }),
          toolUse('s5', undefined, { orphan: true }),
        ],
      },
    },
  ]);
  fs.writeFileSync(
    path.join(subDir, 'agent-child1.meta.json'),
    JSON.stringify({ agentType: 'general-purpose', name: 'helper', description: 'sub worker', model: 'claude-test-model' })
  );

  const session = parseSessionFile(mainFile, { projectDir: dir });

  assert.equal(session.subagents.length, 1);
  assert.deepEqual(session.callStats, {
    toolCalls: 11,
    skillCalls: 2,
    allCalls: 13,
    byTool: [
      { name: 'Read', count: 3 },
      { name: 'Bash', count: 2 },
      { name: 'Grep', count: 2 },
      { name: 'unknown', count: 2 },
      { name: 'Agent', count: 1 },
      { name: 'Edit', count: 1 },
    ],
  });
  assert.equal(session.stats.llmCalls, 2);
  assert.equal(session.stats.toolCalls, 11);
  assert.equal(session.stats.skillCalls, 2);
  assert.equal(session.stats.allCalls, 13);
  assert.deepEqual(byToolMap(session.callStats), { Read: 3, Bash: 2, Grep: 2, unknown: 2, Agent: 1, Edit: 1 });

  // Every visible tool span is counted once (main + subagent), Skill is not in byTool.
  const toolSpans = session.spans.filter((s) => s.kind === 'tool');
  assert.equal(toolSpans.length, 13);
  assert.equal(session.callStats.allCalls, toolSpans.length);
  assert.equal(session.callStats.byTool.some((x) => x.name === 'Skill'), false);
  assert.equal(toolSpans.filter((s) => s.toolName === 'Skill' && s.toolCategory === 'skill').length, 2);
  assert.equal(session.spans.find((s) => s.id === 'tool-t7')?.toolName, 'unknown');
  assert.equal(session.spans.find((s) => s.id === 'agent-child1:tool-s5')?.toolName, 'unknown');

  // Turn counts use the same unified spans.
  assert.equal(session.turns.length, 1);
  assert.equal(session.turns[0].toolCount, 11);
  assert.equal(session.turns[0].skillCount, 2);

  // Bundle export keeps the same mutually-exclusive semantics.
  const bundle = toBundle(session);
  assert.equal(bundle.trace.llm_calls_count, 2);
  assert.equal(bundle.trace.tool_calls_count, 11);
  assert.equal(bundle.trace.skill_calls_count, 2);
  assert.equal(bundle.trace.all_calls_count, 13);
  assert.equal(bundle.turns[0].tool_calls_count, 11);
  assert.equal(bundle.turns[0].skill_calls_count, 2);
  assert.equal(bundle.turns[0].all_calls_count, 13);
  assert.equal(bundle.spans.filter((s) => s.kind === 'tool_call' || s.kind === 'retrieval').length, 13);
});

test('Claude Code transcript: session with no tool calls yields zero stats', (t) => {
  const dir = makeProject(t);
  const file = path.join(dir, 'empty-session.jsonl');
  writeJsonl(file, [
    { type: 'user', timestamp: iso(2000), uuid: 'u1', message: { role: 'user', content: 'just chatting' } },
    {
      type: 'assistant',
      timestamp: iso(2100),
      requestRef: 'req-1',
      message: { id: 'm1', model: 'claude-test-model', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'hi' }] },
    },
  ]);

  const session = parseSessionFile(file, { projectDir: dir });
  assert.deepEqual(session.callStats, { toolCalls: 0, skillCalls: 0, allCalls: 0, byTool: [] });
  assert.equal(session.stats.toolCalls, 0);
  assert.equal(session.stats.skillCalls, 0);
  assert.equal(session.stats.allCalls, 0);
  assert.equal(session.turns[0].toolCount, 0);
  assert.equal(session.turns[0].skillCount, 0);
});
