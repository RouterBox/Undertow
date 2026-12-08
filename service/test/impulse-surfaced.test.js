// Impulse: times_surfaced is incremented once per injected neuron per push.
// Drives handleQuery with stubbed runCypher / callAnthropic, so no Neo4j or network is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleQuery } from '../daemons/impulse.js';

const SURFACED_RE = /times_surfaced = coalesce\(n\.times_surfaced, 0\) \+ 1/;

let promptSeq = 0;

// `candidates` come back from the keyword search; every other read returns nothing.
function harness({ candidates, flashMode, haikuText, namespace, failSurfacedWrite }) {
  const calls = [];
  const logs = [];
  const session = { activeTopics: [], pendingFlashes: [] };
  const deps = {
    // A distinct prompt per run keeps the module-level query cache out of the way.
    req_body: { prompt: `kettle thermostat tuning question number ${++promptSeq}`, session_id: 's1', ...(namespace ? { namespace } : {}) },
    session,
    runCypher: async (q, p) => {
      calls.push({ q, p });
      if (SURFACED_RE.test(q) && failSurfacedWrite) throw new Error('neo4j down');
      if (/'keyword' AS daemon/.test(q)) return candidates.map((name, i) => ({ name, flash: `flash ${name}`, type: 'fact', score: 1 - i * 0.01, daemon: 'keyword' }));
      return [];
    },
    callAnthropic: async () => ({ response: { content: [{ text: haikuText }] } }),
    getEmbedding: async () => null, embeddingsAvailable: () => false,
    isDaemonEnabled: () => false, getDaemonConfig: () => ({ decomposeQueries: false }),
    wonder: {}, prowler: {},
    log: (...a) => logs.push(a),
    flashMode
  };
  const surfaced = () => calls.filter(c => SURFACED_RE.test(c.q));
  return { deps, session, calls, logs, surfaced };
}

test('raw: one statement per push, counting only the neurons written into the block (first 8)', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `N${i + 1}`);
  const h = harness({ candidates: names, flashMode: 'raw' });
  const out = await handleQuery(h.deps);

  assert.equal(h.session.pendingFlashes.length, 1);
  assert.equal(h.surfaced().length, 1, 'one Cypher statement per push');
  const { q, p } = h.surfaced()[0];
  assert.deepEqual(p.names, names.slice(0, 8));
  assert.equal(p.ns, null);
  assert.match(q, /UNWIND \$names AS name/);
  assert.match(q, /\$ns IS NULL AND n\.namespace IS NULL/, 'namespace predicate applied');
  assert.doesNotMatch(q, /last_surfaced/);
  const block = out.responseJson.hookSpecificOutput.additionalContext;
  for (const n of p.names) assert.ok(block.includes(`${n}:`), `${n} is in the injected block`);
  assert.ok(!block.includes('N9:') && !block.includes('N10:'), 'uncounted neurons were not injected');
});

test('curated: counts only the selected neurons, in the session namespace', async () => {
  const h = harness({
    candidates: ['A', 'B', 'C'], flashMode: 'curated', namespace: 'work',
    haikuText: JSON.stringify({ selected: [{ n: 1, why: 'x' }, { n: 3, why: 'y' }], topics_detected: [] })
  });
  await handleQuery(h.deps);

  assert.equal(h.session.pendingFlashes.length, 1);
  assert.equal(h.surfaced().length, 1);
  assert.deepEqual(h.surfaced()[0].p, { names: ['A', 'C'], ns: 'work' });
});

test('curated: nothing selected => no push and no increment', async () => {
  const h = harness({ candidates: ['A', 'B'], flashMode: 'curated', haikuText: JSON.stringify({ selected: [], topics_detected: [] }) });
  await handleQuery(h.deps);

  assert.equal(h.session.pendingFlashes.length, 0);
  assert.equal(h.surfaced().length, 0);
});

test('haiku: counts only the candidates the model says its flashes draw on', async () => {
  const flashed = harness({ candidates: ['A', 'B', 'C'], flashMode: 'haiku', haikuText: JSON.stringify({ flashes: ['~ something about C'], used: [3], topics_detected: [] }) });
  await handleQuery(flashed.deps);
  assert.equal(flashed.surfaced().length, 1);
  assert.deepEqual(flashed.surfaced()[0].p.names, ['C'], 'A and B were candidates only: never shown, never counted');
  const entry = flashed.session.pendingFlashes[0];
  assert.deepEqual(entry.shownNeurons, ['C']);
  assert.deepEqual(entry.sourceNeurons, ['A', 'B', 'C'], 'every candidate the model was given');
  assert.deepEqual(entry.flashes, ['~ something about C']);

  const silent = harness({ candidates: ['A', 'B', 'C'], flashMode: 'haiku', haikuText: JSON.stringify({ flashes: [], used: [1], topics_detected: [] }) });
  await handleQuery(silent.deps);
  assert.equal(silent.surfaced().length, 0);
  assert.equal(silent.session.pendingFlashes.length, 0);
});

test('haiku: the candidates are numbered in the prompt, and the numbers in "used" refer to that list', async () => {
  const h = harness({ candidates: ['A', 'B', 'C'], flashMode: 'haiku', haikuText: JSON.stringify({ flashes: ['~ x'], used: [2], topics_detected: [] }) });
  let userPrompt;
  h.deps.callAnthropic = async (model, system, user) => { userPrompt = user; return { response: { content: [{ text: JSON.stringify({ flashes: ['~ x'], used: [2], topics_detected: [] }) }] } }; };
  await handleQuery(h.deps);
  assert.match(userPrompt, /^1\. \[fact\] A: flash A$/m);
  assert.match(userPrompt, /^2\. \[fact\] B: flash B$/m);
  assert.deepEqual(h.session.pendingFlashes[0].shownNeurons, ['B']);
});

test('haiku: numbers that are out of range, repeated or not integers are ignored', async () => {
  const h = harness({ candidates: ['A', 'B'], flashMode: 'haiku', haikuText: JSON.stringify({ flashes: ['~ x'], used: [2, 2, 0, 9, 'B', 1.5, '1'], topics_detected: [] }) });
  await handleQuery(h.deps);
  assert.deepEqual(h.session.pendingFlashes[0].shownNeurons, ['B', 'A']);
  assert.deepEqual(h.surfaced()[0].p.names, ['B', 'A']);
});

test('haiku: a flash with no usable "used" list counts nothing, and says so in the log', async () => {
  const h = harness({ candidates: ['A', 'B'], flashMode: 'haiku', haikuText: JSON.stringify({ flashes: ['~ something'], topics_detected: [] }) });
  const out = await handleQuery(h.deps);
  assert.equal(h.surfaced().length, 0, 'unknown sources are not counted');
  assert.deepEqual(h.session.pendingFlashes[0].shownNeurons, []);
  assert.deepEqual(h.session.pendingFlashes[0].sourceNeurons, ['A', 'B']);
  assert.ok(out.responseJson.hookSpecificOutput.additionalContext.includes('~ something'), 'the flash is still injected');
  assert.ok(h.logs.some(l => l[1] === 'warn' && /named no candidate/.test(l[2])));
});

test('raw and curated entries carry shownNeurons too', async () => {
  const raw = harness({ candidates: ['A', 'B'], flashMode: 'raw' });
  await handleQuery(raw.deps);
  assert.deepEqual(raw.session.pendingFlashes[0].shownNeurons, ['A', 'B']);

  const curated = harness({ candidates: ['A', 'B', 'C'], flashMode: 'curated', haikuText: JSON.stringify({ selected: [{ n: 2, why: 'x' }], topics_detected: [] }) });
  await handleQuery(curated.deps);
  assert.deepEqual(curated.session.pendingFlashes[0].shownNeurons, ['B']);
});

test('both: with a flash, the raw neurons in the block and the cited candidates are shown', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `N${i + 1}`);
  const h = harness({ candidates: names, flashMode: 'both', haikuText: JSON.stringify({ flashes: ['~ about N10'], used: [10], topics_detected: [] }) });
  await handleQuery(h.deps);
  assert.deepEqual(h.surfaced()[0].p.names, [...names.slice(0, 8), 'N10']);
  assert.deepEqual(h.session.pendingFlashes[0].shownNeurons, [...names.slice(0, 8), 'N10']);
  assert.deepEqual(h.session.pendingFlashes[0].sourceNeurons, names);
});

test('a failed increment is logged, not thrown, and the flash is still returned', async () => {
  const h = harness({ candidates: ['A'], flashMode: 'raw', failSurfacedWrite: true });
  const out = await handleQuery(h.deps);
  await new Promise(r => setImmediate(r)); // let the un-awaited write settle

  assert.ok(out.responseJson.hookSpecificOutput.additionalContext.includes('A:'));
  assert.ok(h.logs.some(l => l[0] === 'error' && l[1] === 'warn' && /neo4j down/.test(l[2])));
});

test('raw: only the 8 shown neurons are tracked for judging', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `N${i + 1}`);
  const h = harness({ candidates: names, flashMode: 'raw' });
  await handleQuery(h.deps);
  const entry = h.session.pendingFlashes[0];
  assert.deepEqual(entry.sourceNeurons, names.slice(0, 8));
  assert.deepEqual(entry.flashNeurons, names.slice(0, 8));
  assert.equal(entry.flashes.length, 8);
  assert.ok(!('N9' in entry.neuronDomains) && !('N10' in entry.neuronDomains));
});

test('both: with no Haiku flash the raw neurons written into the block are still counted', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `N${i + 1}`);
  const h = harness({ candidates: names, flashMode: 'both', haikuText: JSON.stringify({ flashes: [], topics_detected: [] }) });
  const out = await handleQuery(h.deps);
  assert.equal(h.surfaced().length, 1);
  assert.deepEqual(h.surfaced()[0].p.names, names.slice(0, 8));
  assert.ok(out.responseJson.hookSpecificOutput.additionalContext.includes('N1:'), 'raw neurons were injected');
  assert.equal(h.session.pendingFlashes.length, 1, 'the injection is recorded');
  const entry = h.session.pendingFlashes[0];
  assert.deepEqual(entry.flashes, [], 'nothing to judge without a flash');
  assert.deepEqual(entry.shownNeurons, names.slice(0, 8));
  assert.deepEqual(entry.sourceNeurons, names.slice(0, 8), 'a neuron that was not shown cannot take feedback');
});
