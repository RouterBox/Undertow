// Dreamer does not send a turn to the model when the same session went through
// the same turn (same prompt, same reply) a while ago and its summary held
// nothing (repeat-turn.js).
// Uses stubbed runCypher / callAnthropic, so no Neo4j or network is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleSummarize } from '../daemons/dreamer.js';
import { resetGates } from '../downstream-gate.js';
import { turnKey, repeatOfEmptyTurn, noteTurn } from '../repeat-turn.js';

const HOUR = 3600_000;
// A made-up id of UUID shape, built here so no literal one sits in the file.
const uuid = (c) => [8, 4, 4, 4, 12].map(n => c.repeat(n)).join('-');
const turn = (prompt, ...reply) => ({ prompt, reply: reply.map(r => (typeof r === 'string' ? { text: r } : r)) });

// --- the key ---

test('two turns that differ only in ids and times have the same key', () => {
  const a = turnKey(turn('<task-notification> <task-id>b3dzfglw4</task-id> <tool-use-id>toolu_01AbCdEf</tool-use-id> tasks/b3dzfglw4.output done at 2026-01-05T16:37:02.118Z </task-notification>',
    'Checked at 16:37Z: nothing changed.', { tool: `Bash: {"command":"poll ${uuid('a')}"}` }));
  const b = turnKey(turn('<task-notification> <task-id>bqyh0yi1q</task-id> <tool-use-id>toolu_01ZyXwVu</tool-use-id> tasks/bqyh0yi1q.output done at 2026-01-05T17:07:44.902Z </task-notification>',
    'Checked at 17:07Z: nothing changed.', { tool: `Bash: {"command":"poll ${uuid('b')}"}` }));
  assert.equal(a, b);
});

test('a number that is not an id or a time is part of the key', () => {
  const key = (reply) => turnKey(turn('status?', reply));
  assert.notEqual(key('0 errors, queue depth 0'), key('17 errors, queue depth 48211'));
  assert.notEqual(key('deployed v2 to web1'), key('deployed v3 to db7'));
  assert.notEqual(key('1549 neurons'), key('1551 neurons'));
  const edit = (n) => turnKey(turn('go', { tool: `Edit: {"file_path":"a.js","new_string":"limit = ${n}"}` }));
  assert.notEqual(edit(10), edit(500));
});

test('a clock time is ignored only when it is marked as one', () => {
  const key = (reply) => turnKey(turn('status?', reply));
  assert.equal(key('Checked at 16:37Z, all quiet.'), key('Checked at 17:07Z, all quiet.'));
  assert.equal(key('Checked at 4:37 PM, all quiet.'), key('Checked at 5:07 pm, all quiet.'));
  assert.equal(key('Checked at 16:37:02Z, all quiet.'), key('Checked at 17:07:44.5Z, all quiet.'));
  // A bare pair of numbers with a colon is not taken for a time.
  assert.notEqual(key('error at app.js:12:34'), key('error at app.js:98:76'));
  assert.notEqual(key('listening on 127.0.0.1:3030'), key('listening on 127.0.0.1:8080'));
  assert.notEqual(key('listening on localhost:30'), key('listening on localhost:80'));
  assert.notEqual(key('took 1:30'), key('took 45:10'));
  assert.notEqual(key('took 00:01:30'), key('took 00:45:10'));
  assert.notEqual(key('ratio 16:10'), key('ratio 21:10'));
});

test('the prompt is part of the key: a new prompt with a stock reply is a different turn', () => {
  assert.notEqual(turnKey(turn('The staging database moved to the new cluster last night.', 'Noted.')),
    turnKey(turn('ok', 'Noted.')));
});

test('a different word or a different tool call in the reply is a different turn', () => {
  const base = turnKey(turn('p', 'Nothing changed.', { tool: 'Bash: {"command":"curl"}' }));
  assert.notEqual(base, turnKey(turn('p', 'Something changed.', { tool: 'Bash: {"command":"curl"}' })));
  assert.notEqual(base, turnKey(turn('p', 'Nothing changed.', { tool: 'Edit: {"file_path":"a.js"}' })));
  assert.notEqual(base, turnKey(turn('p', 'Nothing changed.')));
});

test('no turn, or a turn with no reply, has no key, and no key is never a repeat', () => {
  assert.equal(turnKey(null), null);
  assert.equal(turnKey(undefined), null);
  assert.equal(turnKey(turn('a prompt with no reply yet')), null);
  const session = {};
  noteTurn(session, null, true);
  assert.equal(repeatOfEmptyTurn(session, null), null);
});

// --- the memory ---

test('an empty summary is remembered for the window and no longer', () => {
  const session = {};
  const key = turnKey(turn('p', 'Nothing changed.'));
  assert.equal(repeatOfEmptyTurn(session, key, 6, 0), null);
  noteTurn(session, key, true, 0);
  assert.equal(repeatOfEmptyTurn(session, key, 6, 30 * 60_000), 30);
  assert.equal(repeatOfEmptyTurn(session, key, 6, 6 * HOUR), null);
  assert.equal(repeatOfEmptyTurn(session, key, 0, 30 * 60_000), null, '0 hours turns the check off');
});

test('a summary that held something forgets the turn', () => {
  const session = {};
  const key = turnKey(turn('p', 'Nothing changed.'));
  noteTurn(session, key, true, 0);
  noteTurn(session, key, false, 1000);
  assert.equal(repeatOfEmptyTurn(session, key, 6, 2000), null);
});

test('only the 50 most recent turns of a session are remembered', () => {
  const session = {};
  const keys = Array.from({ length: 51 }, (_, i) => turnKey(turn('p', `reply ${'x'.repeat(i + 1)}`)));
  keys.forEach((k, i) => noteTurn(session, k, true, i));
  assert.equal(session.emptyTurns.size, 50);
  assert.equal(repeatOfEmptyTurn(session, keys[0], 6, 100), null);
  assert.notEqual(repeatOfEmptyTurn(session, keys[50], 6, 100), null);
});

// --- handleSummarize ---

const EMPTY = { insights: [], updates: [], train_of_thought: [], flash_results: [] };

function transcript(lines) {
  const path = join(mkdtempSync(join(tmpdir(), 'undertow-repeat-turn-')), 't.jsonl');
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n'));
  return path;
}
const notification = (id) => ({ type: 'user', turnOrigin: 'task_notification', timestamp: new Date().toISOString(),
  message: { role: 'user', content: `<task-notification> <task-id>${id}</task-id> <status>completed</status> </task-notification>` } });
const person = (text) => ({ type: 'user', turnOrigin: 'human', timestamp: new Date().toISOString(), message: { role: 'user', content: text } });
const says = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const tick = () => new Promise(r => setTimeout(r, 5));

// `replies` is consumed one per model call: an object is the summarizer's JSON,
// a string is raw reply text, null is a failed call.
function harness({ replies, config = {}, enabled = [] }) {
  resetGates();
  const prompts = [];
  const logs = [];
  const started = [];
  const session = { activeTopics: [], pendingFlashes: [], explicitFeedback: {} };
  const deps = (path) => ({
    req_body: path ? { session_id: 'sess-1', transcript_path: path } : { session_id: 'sess-1' },
    session,
    runCypher: async () => [],
    callAnthropic: async (model, system, user) => {
      prompts.push(user);
      const r = replies.shift();
      if (r === null) return null;
      return { model, response: { content: [{ text: typeof r === 'string' ? r : JSON.stringify(r ?? EMPTY) }], stop_reason: 'end_turn' } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: (name) => enabled.includes(name),
    getDaemonConfig: (name) => (name === 'dreamer' ? config : { schedule: 'session-end', minIntervalSeconds: 0 }),
    wonder: { prepare: async () => { started.push('wonder'); } },
    spider: { run: async () => { started.push('spider'); } },
    janitor: { run: async () => { started.push('janitor'); } },
    prowler: {},
    log: (...a) => logs.push(a),
  });
  const skipped = () => logs.filter(l => /^summarize skipped: /.test(l[2])).length;
  return { deps, session, prompts, logs, started, skipped };
}

test('the same turn a second time is not sent to the model', async () => {
  const h = harness({ replies: [EMPTY] });
  await handleSummarize(h.deps(transcript([notification('b3dzfglw4'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 1);
  await handleSummarize(h.deps(transcript([notification('bqyh0yi1q'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 1, 'no second model call');
  assert.equal(h.skipped(), 1);
});

test('a new prompt answered with the same stock reply is summarized (a person or not)', async () => {
  const h = harness({ replies: [EMPTY, EMPTY, EMPTY] });
  await handleSummarize(h.deps(transcript([person('ok'), says('Noted.')])));
  await handleSummarize(h.deps(transcript([person('The staging database moved to the new cluster last night.'), says('Noted.')])));
  assert.equal(h.prompts.length, 2, 'a new fact is not dropped because the reply repeats');
  await handleSummarize(h.deps(transcript([{ ...notification('a9'), message: { role: 'user', content: '<task-notification> <task-id>a9</task-id> result: the export failed, the output folder is read-only </task-notification>' } }, says('Noted.')])));
  assert.equal(h.prompts.length, 3);
  assert.equal(h.skipped(), 0);
});

test('the same words with different numbers are summarized', async () => {
  const h = harness({ replies: [EMPTY, EMPTY] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('0 errors, queue depth 0.')])));
  await handleSummarize(h.deps(transcript([notification('a2'), says('17 errors, queue depth 48211.')])));
  assert.equal(h.prompts.length, 2);
  assert.equal(h.skipped(), 0);
});

test('a skipped turn still starts Wonder, Spider and Janitor', async () => {
  const h = harness({ replies: [EMPTY], enabled: ['wonder', 'spider', 'janitor'] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  await tick();
  assert.deepEqual([...h.started].sort(), ['janitor', 'spider', 'wonder']);
  h.started.length = 0;
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  await tick();
  assert.equal(h.skipped(), 1);
  assert.deepEqual([...h.started].sort(), ['janitor', 'spider', 'wonder'], 'the Stop hook is the only thing that starts them');
});

test('a turn is summarized again after its summary held something', async () => {
  const held = { ...EMPTY, train_of_thought: ['export folder permissions'] };
  const h = harness({ replies: [held, EMPTY, EMPTY] });
  const same = () => transcript([notification('a1'), says('The export failed because the output folder is read-only.')]);
  await handleSummarize(h.deps(same()));
  await handleSummarize(h.deps(same()));
  assert.equal(h.prompts.length, 2, 'not skipped: the first summary was not empty');
  await handleSummarize(h.deps(same()));
  assert.equal(h.prompts.length, 2, 'skipped now: the second summary was empty');
});

test('a repeated turn is still summarized when a flash is waiting for its verdict', async () => {
  const h = harness({ replies: [EMPTY, EMPTY] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  h.session.pendingFlashes.push({ turn: Date.now(), flashes: ['a flash'], sourceNeurons: ['N'], neuronDomains: { N: true }, neuronDaemons: { N: 'vector' } });
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 2);
});

test('a repeated turn is still summarized when explicit feedback is waiting', async () => {
  const h = harness({ replies: [EMPTY, EMPTY] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  h.session.explicitFeedback.N = { verdict: 'useful' };
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 2);
});

test('dreamer.repeatTurnHours 0 turns the check off', async () => {
  const h = harness({ replies: [EMPTY, EMPTY], config: { repeatTurnHours: 0 } });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 2);
});

test('a failed model call is not remembered as an empty summary', async () => {
  const h = harness({ replies: [null, EMPTY] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 2);
  assert.equal(h.skipped(), 0);
});

test('a reply that could not be parsed, or held no JSON, is not remembered as empty', async () => {
  for (const bad of ['{"insights": [', 'I have nothing to add.']) {
    const h = harness({ replies: [bad, EMPTY] });
    await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
    await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
    assert.equal(h.prompts.length, 2, bad);
  }
});

test('a turn with no transcript is never skipped', async () => {
  const h = harness({ replies: [EMPTY, EMPTY, EMPTY] });
  await handleSummarize(h.deps(null));
  await handleSummarize(h.deps(null));
  await handleSummarize(h.deps(join(tmpdir(), 'undertow-no-such-transcript.jsonl')));
  assert.equal(h.prompts.length, 3);
  assert.equal(h.skipped(), 0);
});

test('sessions do not share what they remember', async () => {
  const a = harness({ replies: [EMPTY] });
  await handleSummarize(a.deps(transcript([notification('a1'), says('Nothing changed.')])));
  const b = harness({ replies: [EMPTY] });
  await handleSummarize(b.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(b.prompts.length, 1);
});
