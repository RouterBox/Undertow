// Dreamer: a flash drawn from several neurons is one row per neuron in the
// injection record. The judge must be shown its text once, and its verdict
// must still reach every one of those neurons.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize } from '../daemons/dreamer.js';

async function stop(session, verdicts) {
  const writes = [];
  let prompt = null;
  await handleSummarize({
    req_body: { session_id: 's1' },
    session,
    runCypher: async (q, p) => { writes.push({ q, p }); return []; },
    callAnthropic: async (model, system, user) => {
      prompt = user;
      return { model, response: { content: [{ text: JSON.stringify({ insights: [], updates: [], train_of_thought: [], flash_results: verdicts }) }] } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: () => {}
  });
  return { prompt, writes };
}

const entry = () => ({
  turn: Date.now(),
  flashes: ['~ A, B and C together', '~ A, B and C together', '~ A, B and C together', '~ about D'],
  flashNeurons: ['A', 'B', 'C', 'D'],
  sourceNeurons: ['A', 'B', 'C', 'D'],
  neuronDomains: { A: true, B: true, C: true, D: true },
  neuronDaemons: {}
});

const listed = (prompt) => prompt.slice(prompt.indexOf('Flashes that were injected this turn:'), prompt.indexOf('Existing neurons'));

test('a flash drawn from three neurons is listed once for the judge', async () => {
  const session = { activeTopics: [], pendingFlashes: [entry()] };
  const { prompt } = await stop(session, []);
  assert.equal(listed(prompt).split('~ A, B and C together').length - 1, 1);
  assert.equal(listed(prompt).split('~ about D').length - 1, 1);
});

test('the same text in two entries of the turn is listed once too', async () => {
  const session = { activeTopics: [], pendingFlashes: [entry(), { ...entry(), flashes: ['~ about D'], flashNeurons: ['D'], sourceNeurons: ['D'] }] };
  const { prompt } = await stop(session, []);
  assert.equal(listed(prompt).split('~ about D').length - 1, 1);
});

test('the verdict on that flash still reaches each of its neurons, and no other', async () => {
  const session = { activeTopics: [], pendingFlashes: [entry()] };
  const { writes } = await stop(session, [
    { flash_text: '~ A, B and C together', status: 'pursued' },
    { flash_text: '~ about D', status: 'dismissed' }
  ]);
  const names = (re) => [...new Set(writes.filter(w => re.test(w.q)).map(w => w.p.name))].sort();
  assert.deepEqual(names(/times_pursued = n\.times_pursued \+ 1/), ['A', 'B', 'C']);
  assert.deepEqual(names(/times_dismissed = n\.times_dismissed \+ 1/), ['D']);
  assert.ok(session.pendingFlashes[0].judged);
});
