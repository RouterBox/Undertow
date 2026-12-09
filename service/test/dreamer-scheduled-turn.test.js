// A scheduled wakeup starts a new turn. Its prompt line is isMeta (like harness
// text) but carries a turnOrigin; Dreamer used to skip it, so the excerpt, the
// summarizer input and the restatement paragraphs of a scheduled turn also held
// the replies of every turn since the last typed prompt.
// Fixtures are invented (a bread oven). Stubbed runCypher / callAnthropic and a
// temp transcript; no Neo4j or network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleSummarize, buildTranscriptExcerpt, restatementParagraphs } from '../daemons/dreamer.js';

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

const user = (content, fields = {}) => JSON.stringify({ type: 'user', ...fields, message: { role: 'user', content } });
const assistant = (text) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const scheduled = (content) => user(content, { isMeta: true, promptSource: 'system', turnOrigin: 'scheduled' });
const reminder = () => user('<system-reminder>harness text</system-reminder>', { isMeta: true });

// A typed turn, then two scheduled turns one after the other. The first
// scheduled turn restates the memory; the second acts on it.
const RAW = [
  user('What do you remember about the bread oven preheat?', { turnOrigin: 'human' }),
  assistant('TYPED TURN REPLY'),
  scheduled('Scheduled check one: look at the bread oven preheat.'),
  assistant(RESTATED),
  scheduled('Scheduled check two: load the next batch.'),
  reminder(),
  assistant(BUILT_ON)
].join('\n');

test('the excerpt of a scheduled turn holds that turn only', () => {
  const excerpt = buildTranscriptExcerpt(RAW);
  assert.ok(excerpt.startsWith('User: Scheduled check two: load the next batch.'), excerpt.slice(0, 80));
  assert.ok(excerpt.includes(BUILT_ON));
  assert.ok(!excerpt.includes(RESTATED), 'the earlier scheduled turn is not in it');
  assert.ok(!excerpt.includes('TYPED TURN REPLY'), 'nor the typed turn before that');
  assert.ok(!excerpt.includes('harness text'), 'harness text is still skipped');
});

test('the restatement paragraphs of a scheduled turn are that turn\'s own', () => {
  assert.deepEqual(restatementParagraphs(RAW), [BUILT_ON]);
});

test('harness text with no turnOrigin does not start a turn', () => {
  const raw = [scheduled('Scheduled check.'), assistant('first part'), reminder(), assistant('second part')].join('\n');
  assert.deepEqual(restatementParagraphs(raw), ['first part', 'second part']);
});

test('a typed prompt after a scheduled turn is a turn a person started', () => {
  const raw = [scheduled('Scheduled check.'), assistant(RESTATED), user('And now?', { turnOrigin: 'human' }), assistant(RESTATED)].join('\n');
  assert.deepEqual(restatementParagraphs(raw), []);
});

test('the second of two scheduled turns is judged on its own reply: its pursuit is not withheld for the first one\'s restatement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'undertow-sched-'));
  const path = join(dir, 't.jsonl');
  writeFileSync(path, RAW);
  const calls = [];
  const logs = [];
  const prompts = [];
  const flash = `${NEURON.name}: ${NEURON.flash_summary}`;
  const session = {
    activeTopics: [],
    pendingFlashes: [{
      turn: Date.now(), flashes: [flash], flashNeurons: [NEURON.name], sourceNeurons: [NEURON.name],
      neuronDomains: { [NEURON.name]: true }, neuronDaemons: { [NEURON.name]: 'lexical' }
    }]
  };
  await handleSummarize({
    req_body: { session_id: 's1', transcript_path: path },
    session,
    runCypher: async (q, p) => {
      calls.push({ q, p });
      if (/RETURN n\.name AS name, n\.uid AS uid/.test(q) && p?.names?.includes(NEURON.name)) return [NEURON];
      return [];
    },
    callAnthropic: async (model, system, prompt) => {
      prompts.push(prompt);
      return { model: 'claude-sonnet-5-5', response: { content: [{ text: JSON.stringify({ insights: [], updates: [], train_of_thought: [], flash_results: [{ flash_text: flash, status: 'pursued' }] }) }] } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (...a) => logs.push(a)
  });
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(BUILT_ON) && !prompts[0].includes(RESTATED), 'the summarizer is sent the second scheduled turn only');
  const pursued = calls.filter(c => c.p?.name === NEURON.name && /times_pursued = n\.times_pursued \+ 1/.test(c.q)).length;
  assert.equal(pursued, 1, 'pursuit applied');
  assert.ok(!logs.some(l => /restatement/.test(l[2])), 'nothing withheld');
});
