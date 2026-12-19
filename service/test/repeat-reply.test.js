// Dreamer does not summarize a turn whose reply repeats one that was summarized
// a while ago and held nothing (repeat-reply.js).
// Uses stubbed runCypher / callAnthropic, so no Neo4j or network is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleSummarize } from '../daemons/dreamer.js';
import { replyKey, repeatOfEmptyReply, noteReply } from '../repeat-reply.js';

const HOUR = 3600_000;

// --- the key and the memory ---

test('two replies that differ only in ids and numbers have the same key', () => {
  const a = replyKey([{ text: 'Task b3dzfglw4 finished at 16:37: 1549 neurons, nothing changed.' }, { tool: 'Bash: {"command":"curl -m 1900"}' }]);
  const b = replyKey([{ text: 'Task bqyh0yi1q finished at 17:07: 1551 neurons, nothing changed.' }, { tool: 'Bash: {"command":"curl -m 1900"}' }]);
  assert.equal(a, b);
});

test('a reply with a different word, or a different tool call, has a different key', () => {
  const base = replyKey([{ text: 'Nothing changed.' }, { tool: 'Bash: {"command":"curl"}' }]);
  assert.notEqual(base, replyKey([{ text: 'Something changed.' }, { tool: 'Bash: {"command":"curl"}' }]));
  assert.notEqual(base, replyKey([{ text: 'Nothing changed.' }, { tool: 'Edit: {"file_path":"a.js"}' }]));
  assert.notEqual(base, replyKey([{ text: 'Nothing changed.' }]));
});

test('a turn with no reply has no key, and no key is never a repeat', () => {
  assert.equal(replyKey([]), null);
  assert.equal(replyKey(undefined), null);
  const session = {};
  noteReply(session, null, true);
  assert.equal(repeatOfEmptyReply(session, null), null);
});

test('an empty summary is remembered for the window and no longer', () => {
  const session = {};
  const key = replyKey([{ text: 'Nothing changed.' }]);
  assert.equal(repeatOfEmptyReply(session, key, 6, 0), null);
  noteReply(session, key, true, 0);
  assert.equal(repeatOfEmptyReply(session, key, 6, 30 * 60_000), 30);
  assert.equal(repeatOfEmptyReply(session, key, 6, 6 * HOUR), null);
  assert.equal(repeatOfEmptyReply(session, key, 0, 30 * 60_000), null, '0 hours turns the check off');
});

test('a summary that held something forgets the reply', () => {
  const session = {};
  const key = replyKey([{ text: 'Nothing changed.' }]);
  noteReply(session, key, true, 0);
  noteReply(session, key, false, 1000);
  assert.equal(repeatOfEmptyReply(session, key, 6, 2000), null);
});

test('only the 50 most recent replies of a session are remembered', () => {
  const session = {};
  const keys = Array.from({ length: 51 }, (_, i) => replyKey([{ text: `reply ${'x'.repeat(i + 1)}` }]));
  keys.forEach((k, i) => noteReply(session, k, true, i));
  assert.equal(session.emptyReplies.size, 50);
  assert.equal(repeatOfEmptyReply(session, keys[0], 6, 100), null);
  assert.notEqual(repeatOfEmptyReply(session, keys[50], 6, 100), null);
});

// --- handleSummarize ---

const EMPTY = { insights: [], updates: [], train_of_thought: [], flash_results: [] };

function transcript(lines) {
  const path = join(mkdtempSync(join(tmpdir(), 'undertow-repeat-reply-')), 't.jsonl');
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n'));
  return path;
}
const notification = (id) => ({ type: 'user', turnOrigin: 'task_notification', timestamp: new Date().toISOString(),
  message: { role: 'user', content: `<task-notification> <task-id>${id}</task-id> <status>completed</status> </task-notification>` } });
const says = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

// `replies` is consumed one per model call: an object is the summarizer's JSON.
function harness({ replies, config = {}, session = {} }) {
  const prompts = [];
  const logs = [];
  const started = [];
  const s = { activeTopics: [], pendingFlashes: [], explicitFeedback: {}, ...session };
  const deps = (path) => ({
    req_body: { session_id: 'sess-1', transcript_path: path },
    session: s,
    runCypher: async () => [],
    callAnthropic: async (model, system, user) => {
      prompts.push(user);
      return { model, response: { content: [{ text: JSON.stringify(replies.shift() ?? EMPTY) }], stop_reason: 'end_turn' } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: (name) => name === 'spider',
    getDaemonConfig: (name) => (name === 'dreamer' ? config : name === 'spider' ? { schedule: 'session-end', minIntervalSeconds: 0 } : {}),
    wonder: {}, janitor: {}, prowler: {},
    spider: { run: async () => { started.push('spider'); } },
    log: (...a) => logs.push(a),
  });
  const skipped = () => logs.filter(l => /^summarize skipped: /.test(l[2])).length;
  return { deps, session: s, prompts, logs, started, skipped };
}

test('the same reply to a second notification is not summarized again', async () => {
  const h = harness({ replies: [EMPTY] });
  await handleSummarize(h.deps(transcript([notification('b3dzfglw4'), says('Run 41 finished: nothing changed.')])));
  assert.equal(h.prompts.length, 1);
  await new Promise(r => setTimeout(r, 5));
  const spiderRuns = h.started.length;
  await handleSummarize(h.deps(transcript([notification('bqyh0yi1q'), says('Run 42 finished: nothing changed.')])));
  assert.equal(h.prompts.length, 1, 'no second model call');
  assert.equal(h.skipped(), 1);
  assert.equal(h.started.length, spiderRuns, 'a skipped turn starts no downstream daemon');
});

test('a different reply is summarized, and so is the first one after it held something', async () => {
  const insight = { ...EMPTY, train_of_thought: ['spider scheduling'] };
  const h = harness({ replies: [EMPTY, insight, EMPTY] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  await handleSummarize(h.deps(transcript([notification('a2'), says('The export failed because the output folder is read-only; it has to be writable first.')])));
  assert.equal(h.prompts.length, 2, 'a reply that says something new is summarized');
  // That reply held something, so the same reply again is summarized again.
  await handleSummarize(h.deps(transcript([notification('a3'), says('The export failed because the output folder is read-only; it has to be writable first.')])));
  assert.equal(h.prompts.length, 3);
  assert.equal(h.skipped(), 0);
});

test('a repeated reply is still summarized when a flash is waiting for its verdict', async () => {
  const h = harness({ replies: [EMPTY, EMPTY] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  h.session.pendingFlashes.push({ turn: Date.now(), flashes: ['a flash'], sourceNeurons: ['N'], neuronDomains: { N: true }, neuronDaemons: { N: 'vector' } });
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 2);
});

test('a repeated reply is still summarized when explicit feedback is waiting', async () => {
  const h = harness({ replies: [EMPTY, EMPTY] });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  h.session.explicitFeedback.N = { verdict: 'useful' };
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 2);
});

test('dreamer.repeatReplyHours 0 turns the check off', async () => {
  const h = harness({ replies: [EMPTY, EMPTY], config: { repeatReplyHours: 0 } });
  await handleSummarize(h.deps(transcript([notification('a1'), says('Nothing changed.')])));
  await handleSummarize(h.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(h.prompts.length, 2);
});

test('a reply that could not be parsed is not remembered as empty', async () => {
  const h = harness({ replies: [] });
  const d = h.deps(transcript([notification('a1'), says('Nothing changed.')]));
  let calls = 0;
  d.callAnthropic = async (model) => { calls++; return { model, response: { content: [{ text: calls === 1 ? 'not json at all' : JSON.stringify(EMPTY) }], stop_reason: 'end_turn' } }; };
  await handleSummarize(d);
  const d2 = h.deps(transcript([notification('a2'), says('Nothing changed.')]));
  d2.callAnthropic = d.callAnthropic;
  await handleSummarize(d2);
  assert.equal(calls, 2);
});

test('sessions do not share what they remember', async () => {
  const a = harness({ replies: [EMPTY] });
  const b = harness({ replies: [EMPTY] });
  await handleSummarize(a.deps(transcript([notification('a1'), says('Nothing changed.')])));
  await handleSummarize(b.deps(transcript([notification('a2'), says('Nothing changed.')])));
  assert.equal(b.prompts.length, 1);
});
