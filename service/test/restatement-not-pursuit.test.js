// A turn that only restates an injected flash is not pursuit (re-flash
// investigation 2026-11-27): the judge said "pursued", the neuron was rewarded
// and ranked top again next tick. Dreamer now withholds an inferred pursuit when
// a paragraph of the assistant's own text echoes the neuron (echoOf), and logs it.
// Only on a turn no person started (turnOrigin 'scheduled', 'task_notification'):
// a person's turn that answers by quoting a flashed memory is real use (PR 49
// review). Fixtures are invented (a bread oven); they exercise the same sides
// of the echo thresholds: RESTATED and QUOTED share most of their words with the
// neuron, BUILT_ON shares fewer than ECHO_MIN_SHARED.
// Uses stubbed runCypher / callAnthropic and a temp transcript; no Neo4j or network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleSummarize, restatementOf, assistantParagraphs, restatementParagraphs } from '../daemons/dreamer.js';

const NEURON = {
  name: 'Bread oven thermostat overshoot',
  uid: '00000000-0000-4000-8000-000000000001',
  flash_summary: 'The bread oven thermostat overshoots by 15 degrees on preheat, so wait for the second click',
  body: 'When the bread oven first reaches its set temperature, the thermostat lets the element run on and the chamber overshoots by about 15 degrees. '
    + 'It settles at the second click of the relay. Load the loaves then, not at the first click.'
};

const RESTATED = 'Undertow reminds me: Bread oven thermostat overshoot. The bread oven thermostat overshoots by 15 degrees '
  + 'on preheat, so wait for the second click, which is when the chamber settles.';
const BUILT_ON = 'Second click came at 230 degrees again, so I loaded the loaves on the same shelf and went back to shaping the next batch.';

const PURSUE_RE = /times_pursued = n\.times_pursued \+ 1/;
const DISMISS_RE = /times_dismissed = n\.times_dismissed \+ 1/;

// The prompt lines Claude Code writes: a scheduled wakeup is isMeta with
// turnOrigin 'scheduled'; a typed prompt has turnOrigin 'human'.
const SCHEDULED = { isMeta: true, promptSource: 'system', turnOrigin: 'scheduled', content: 'Scheduled check: look at the bread oven preheat.' };
const HUMAN = { promptSource: 'typed', turnOrigin: 'human', content: 'What do you remember about the bread oven preheat?' };
const NO_ORIGIN = { content: 'Scheduled check: look at the bread oven preheat.' };

function transcriptFile(...assistantTexts) {
  return transcriptFileFrom(SCHEDULED, ...assistantTexts);
}

function transcriptFileFrom(promptLine, ...assistantTexts) {
  const dir = mkdtempSync(join(tmpdir(), 'undertow-restate-'));
  const path = join(dir, 't.jsonl');
  const { content, ...fields } = promptLine;
  const lines = [
    { type: 'user', ...fields, message: { role: 'user', content } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat oven-log.txt' } }] } },
    ...assistantTexts.map(text => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }))
  ];
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n'));
  return path;
}

function harness({ transcript, status = 'pursued', feedback }) {
  const calls = [];
  const logs = [];
  const session = {
    activeTopics: [],
    pendingFlashes: [{
      turn: Date.now(),
      flashes: [`${NEURON.name}: ${NEURON.flash_summary}`],
      flashNeurons: [NEURON.name],
      sourceNeurons: [NEURON.name],
      neuronDomains: { [NEURON.name]: true },
      neuronDaemons: { [NEURON.name]: 'lexical' }
    }],
    explicitFeedback: feedback
  };
  const deps = {
    req_body: { session_id: 's1', transcript_path: transcript },
    session,
    runCypher: async (q, p) => {
      calls.push({ q, p });
      if (/RETURN n\.name AS name, n\.uid AS uid/.test(q) && p?.names?.includes(NEURON.name)) return [NEURON];
      return [];
    },
    callAnthropic: async () => ({
      model: 'claude-sonnet-5-5',
      response: { content: [{ text: JSON.stringify({ insights: [], updates: [], train_of_thought: [], flash_results: [{ flash_text: session.pendingFlashes[0].flashes[0], status }] }) }] }
    }),
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (...a) => logs.push(a)
  };
  const count = (re) => calls.filter(c => c.p && c.p.name === NEURON.name && re.test(c.q)).length;
  return { deps, calls, logs, count };
}

test('restatementOf: a paragraph that restates the neuron matches; one that builds on it does not', () => {
  const hit = restatementOf(NEURON, [BUILT_ON, RESTATED]);
  assert.ok(hit, 'restatement found');
  assert.equal(hit.neuron.uid, NEURON.uid);
  assert.equal(restatementOf(NEURON, [BUILT_ON]), null);
  assert.equal(restatementOf(NEURON, []), null);
});

test('assistantParagraphs: assistant text only, split on blank lines; [] for non-JSONL', () => {
  const raw = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'USER PROMPT' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'TOOL INPUT' } }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'first para\n\nsecond para' }] } })
  ].join('\n');
  assert.deepEqual(assistantParagraphs(raw), ['first para', 'second para']);
  assert.deepEqual(assistantParagraphs('not jsonl'), []);
});

test('a turn that restates the flash is not counted as pursuit (neutral), and is logged with name and uid', async () => {
  const h = harness({ transcript: transcriptFile(RESTATED) });
  await handleSummarize(h.deps);
  assert.equal(h.count(PURSUE_RE), 0, 'no pursuit reward');
  assert.equal(h.count(DISMISS_RE), 0, 'not dismissed either');
  assert.ok(!h.calls.some(c => /d\.pursued|d\.dismissed/.test(c.q)), 'no daemon counter');
  const line = h.logs.find(l => l[1] === 'info' && /^pursuit withheld: restatement of /.test(l[2]));
  assert.ok(line, 'info log for the withheld pursuit');
  assert.ok(line[2].includes(NEURON.name) && line[2].includes(NEURON.uid));
  assert.ok(h.logs.some(l => /^pursuit: ○ restatement /.test(l[2])), 'per-flash line says restatement');
  assert.ok(!h.logs.some(l => /^pursuit: ✓/.test(l[2])));
});

test('genuine use (acts on it, builds on it without restating) still counts as pursuit', async () => {
  const h = harness({ transcript: transcriptFile(BUILT_ON) });
  await handleSummarize(h.deps);
  assert.equal(h.count(PURSUE_RE), 1);
  assert.ok(!h.logs.some(l => /restatement/.test(l[2])));
});

test('explicit used feedback still pursues, even when the turn restates the flash', async () => {
  const h = harness({ transcript: transcriptFile(RESTATED), status: 'dismissed', feedback: { [NEURON.name]: { verdict: 'used', note: '', ts: 1 } } });
  await handleSummarize(h.deps);
  assert.equal(h.count(PURSUE_RE), 1);
});

test('a judged dismissal is unaffected by the check', async () => {
  const h = harness({ transcript: transcriptFile(RESTATED), status: 'dismissed' });
  await handleSummarize(h.deps);
  assert.equal(h.count(DISMISS_RE), 1);
  assert.equal(h.count(PURSUE_RE), 0);
});

// Synthetic version of the reviewed real use: a person asks about a project and
// the reply answers by quoting the flashed memory almost word for word.
const QUOTED = 'From Undertow: Bread oven thermostat overshoot. The bread oven thermostat overshoots by 15 degrees '
  + 'on preheat, so wait for the second click: the chamber overshoots when the oven first reaches its set temperature and settles at the second click of the relay, so load the loaves then.';

test('restatementParagraphs: paragraphs only on a turn no person started', () => {
  const lines = (prompt) => {
    const { content, ...fields } = prompt;
    return [
      JSON.stringify({ type: 'user', ...fields, message: { role: 'user', content } }),
      JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>harness text</system-reminder>' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'a para' }] } })
    ].join('\n');
  };
  assert.deepEqual(restatementParagraphs(lines(SCHEDULED)), ['a para']);
  assert.deepEqual(restatementParagraphs(lines({ ...SCHEDULED, turnOrigin: 'task_notification', isMeta: false })), ['a para']);
  assert.deepEqual(restatementParagraphs(lines(HUMAN)), [], 'a person started the turn');
  assert.deepEqual(restatementParagraphs(lines(NO_ORIGIN)), [], 'unknown origin keeps the pursuit');
  assert.deepEqual(restatementParagraphs('not jsonl'), []);
});

test("a person's turn that answers by quoting the flash still counts as pursuit", async () => {
  assert.ok(restatementOf(NEURON, [QUOTED]), 'the quote echoes the neuron: the unnarrowed check would withhold it');
  const h = harness({ transcript: transcriptFileFrom(HUMAN, QUOTED) });
  await handleSummarize(h.deps);
  assert.equal(h.count(PURSUE_RE), 1);
  assert.ok(!h.logs.some(l => /restatement/.test(l[2])));
});

test('a transcript with no turnOrigin keeps the pursuit (unsure: do not withhold)', async () => {
  const h = harness({ transcript: transcriptFileFrom(NO_ORIGIN, RESTATED) });
  await handleSummarize(h.deps);
  assert.equal(h.count(PURSUE_RE), 1);
});

test('a task-notification turn that restates the flash is withheld like a scheduled one', async () => {
  const h = harness({ transcript: transcriptFileFrom({ promptSource: 'system', turnOrigin: 'task_notification', content: '<task-notification>tick done</task-notification>' }, RESTATED) });
  await handleSummarize(h.deps);
  assert.equal(h.count(PURSUE_RE), 0);
  assert.ok(h.logs.some(l => /^pursuit withheld: restatement of /.test(l[2])));
});

// A short paragraph that acts on the memory shares most of its own few words
// with the neuron (5 of 8), which is over the echo thresholds, but it holds
// under half of the neuron's name and summary: it is use, not a restatement.
const ACTED_ON = 'Waited for the second click on the oven thermostat before loading the loaves.';
// A restatement that is as short: the summary said again.
const SHORT_RESTATED = 'The bread oven thermostat overshoots by 15 degrees on preheat; wait for the second click.';

test('restatementOf: a short paragraph that acts on the memory is not a restatement; a short one that repeats it is', () => {
  assert.equal(restatementOf(NEURON, [ACTED_ON]), null);
  assert.ok(restatementOf(NEURON, [SHORT_RESTATED]));
  assert.ok(restatementOf(NEURON, [ACTED_ON, RESTATED]), 'a restating paragraph beside it is still found');
  // With no name or summary to compare, the echo check decides alone.
  assert.ok(restatementOf({ body: NEURON.body }, [NEURON.body]));
});

test('a scheduled turn whose short reply acts on the memory counts as pursuit', async () => {
  const h = harness({ transcript: transcriptFile(ACTED_ON) });
  await handleSummarize(h.deps);
  assert.equal(h.count(PURSUE_RE), 1);
  assert.ok(!h.logs.some(l => /restatement/.test(l[2])));
});
