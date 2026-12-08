// Impulse: times_surfaced is incremented once per injected neuron per push.
// Drives handleQuery with stubbed runCypher / callAnthropic, so no Neo4j or network is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleQuery } from '../daemons/impulse.js';

const SURFACED_RE = /times_surfaced = coalesce\(n\.times_surfaced, 0\) \+ 1/;

let promptSeq = 0;

// `candidates` (names, or {name, uid}) come back from the keyword search; every other
// read returns nothing. Pass `session` to run a second query on the same session.
function harness({ candidates, flashMode, haikuText, namespace, failSurfacedWrite, session = { activeTopics: [], pendingFlashes: [] } }) {
  const calls = [];
  const logs = [];
  const deps = {
    // A distinct prompt per run keeps the module-level query cache out of the way.
    req_body: { prompt: `kettle thermostat tuning question number ${++promptSeq}`, session_id: 's1', ...(namespace ? { namespace } : {}) },
    session,
    runCypher: async (q, p) => {
      calls.push({ q, p });
      if (SURFACED_RE.test(q) && failSurfacedWrite) throw new Error('neo4j down');
      if (/'keyword' AS daemon/.test(q)) return candidates.map((c, i) => {
        const { name, uid } = typeof c === 'string' ? { name: c } : c;
        return { name, uid, flash: `flash ${name}`, type: 'fact', score: 1 - i * 0.01, daemon: 'keyword' };
      });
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

// The model's reply in haiku / both mode: each flash names the candidates it draws on.
const reply = (flashes) => JSON.stringify({ flashes, topics_detected: [] });

test('haiku: each flash records the candidates it draws on, and only those are counted', async () => {
  const h = harness({ candidates: ['A', 'B', 'C', 'D'], flashMode: 'haiku', haikuText: reply([
    { text: '~ something about C', from: [3] },
    { text: '~ A and D together', from: [1, 4] }
  ]) });
  const out = await handleQuery(h.deps);

  assert.equal(h.session.pendingFlashes.length, 1);
  const entry = h.session.pendingFlashes[0];
  // The shape raw and curated use: flashes[i] is the line flashNeurons[i] was shown in.
  assert.deepEqual(entry.flashNeurons, ['C', 'A', 'D']);
  assert.deepEqual(entry.flashes, ['~ something about C', '~ A and D together', '~ A and D together']);
  assert.deepEqual(entry.flashUids, []);
  assert.deepEqual(entry.sourceNeurons, ['A', 'B', 'C', 'D'], 'every candidate the model was given');
  assert.deepEqual(Object.keys(entry.neuronDomains), ['A', 'B', 'C', 'D']);

  assert.equal(h.surfaced().length, 1);
  assert.deepEqual(h.surfaced()[0].p.names, ['C', 'A', 'D'], 'B was a candidate only: never shown, never counted');
  const block = out.responseJson.hookSpecificOutput.additionalContext;
  assert.ok(block.includes('Haiku interpretation:\n~ something about C\n~ A and D together'), 'each flash is injected once, as text');
});

test('haiku: no flash => no entry and no increment', async () => {
  const h = harness({ candidates: ['A', 'B', 'C'], flashMode: 'haiku', haikuText: reply([]) });
  await handleQuery(h.deps);
  assert.equal(h.surfaced().length, 0);
  assert.equal(h.session.pendingFlashes.length, 0);
});

test('haiku: the candidates are numbered in the prompt, and the numbers in "from" refer to that list', async () => {
  const h = harness({ candidates: ['A', 'B', 'C'], flashMode: 'haiku' });
  let userPrompt;
  h.deps.callAnthropic = async (model, system, user) => { userPrompt = user; return { response: { content: [{ text: reply([{ text: '~ x', from: [2] }]) }] } }; };
  await handleQuery(h.deps);
  assert.match(userPrompt, /^1\. \[fact\] A: flash A$/m);
  assert.match(userPrompt, /^2\. \[fact\] B: flash B$/m);
  assert.deepEqual(h.session.pendingFlashes[0].flashNeurons, ['B']);
});

test('haiku: numbers that are out of range, repeated or not whole numbers are ignored', async () => {
  const h = harness({ candidates: ['A', 'B'], flashMode: 'haiku', haikuText: reply([{ text: '~ x', from: [2, 2, 0, 9, 'B', 1.5, true, null, '1'] }]) });
  await handleQuery(h.deps);
  assert.deepEqual(h.session.pendingFlashes[0].flashNeurons, ['B', 'A']);
  assert.deepEqual(h.surfaced()[0].p.names, ['B', 'A']);
});

for (const [what, flash] of [
  ['a bare string', '~ something'],
  ['no "from"', { text: '~ something' }],
  ['a "from" that is not a list', { text: '~ something', from: 'the second one' }],
  ['a "from" with no usable number', { text: '~ something', from: [0, 7, 'x'] }]
]) {
  test(`haiku: a flash with ${what} is still injected, judged against every candidate, and counts nothing`, async () => {
    const h = harness({ candidates: ['A', 'B'], flashMode: 'haiku', haikuText: reply([flash]) });
    const out = await handleQuery(h.deps);
    assert.ok(out.responseJson.hookSpecificOutput.additionalContext.includes('~ something'), 'the flash is still injected');
    assert.equal(h.session.pendingFlashes.length, 1);
    const entry = h.session.pendingFlashes[0];
    assert.deepEqual(entry.flashes, ['~ something']);
    assert.ok(!('flashNeurons' in entry), 'no per-flash record: a verdict goes to the candidates as a whole');
    assert.deepEqual(entry.sourceNeurons, ['A', 'B']);
    assert.equal(h.surfaced().length, 0, 'unknown sources are not counted');
    assert.ok(h.logs.some(l => l[1] === 'warn' && /did not name their candidates/.test(l[2])));
  });
}

test('haiku: one flash with its candidates and one without are recorded apart', async () => {
  const h = harness({ candidates: ['A', 'B', 'C'], flashMode: 'haiku', haikuText: reply([{ text: '~ about B', from: [2] }, '~ unattributed']) });
  const out = await handleQuery(h.deps);
  const block = out.responseJson.hookSpecificOutput.additionalContext;
  assert.ok(block.includes('~ about B') && block.includes('~ unattributed'));

  const [loose, exact] = h.session.pendingFlashes;
  assert.equal(h.session.pendingFlashes.length, 2);
  assert.deepEqual(loose.flashes, ['~ unattributed']);
  assert.ok(!('flashNeurons' in loose));
  assert.deepEqual(loose.sourceNeurons, ['A', 'C'], 'B has its own flash, so it is not judged a second time here');
  assert.deepEqual(exact.flashes, ['~ about B']);
  assert.deepEqual(exact.flashNeurons, ['B']);
  assert.deepEqual(exact.sourceNeurons, ['A', 'B', 'C']);
  assert.equal(loose.turn, exact.turn);
  assert.deepEqual(h.surfaced().map(c => c.p.names), [['B']]);
});

test('haiku: a flash entry that is not text is dropped', async () => {
  const h = harness({ candidates: ['A', 'B'], flashMode: 'haiku', haikuText: reply([null, 7, { from: [1] }, { text: '  ', from: [1] }, { text: '~ about B', from: [2] }]) });
  const out = await handleQuery(h.deps);
  assert.deepEqual(h.session.pendingFlashes.map(e => e.flashNeurons), [['B']]);
  assert.match(out.responseJson.hookSpecificOutput.additionalContext, /\(1 flashes from 2 candidates/);
});

test('haiku: a neuron shown in a flash is not a candidate again within the window; the others are', async () => {
  const session = { activeTopics: [], pendingFlashes: [] };
  const first = harness({ session, candidates: ['A', { name: 'B', uid: 'u-b' }, 'C'], flashMode: 'haiku', haikuText: reply([{ text: '~ about A and B', from: [1, 2] }]) });
  await handleQuery(first.deps);
  assert.deepEqual(session.pendingFlashes[0].flashUids, ['u-b']);

  const second = harness({ session, candidates: ['A', { name: 'B renamed', uid: 'u-b' }, 'C', 'D'], flashMode: 'haiku' });
  let userPrompt;
  second.deps.callAnthropic = async (model, system, user) => { userPrompt = user; return { response: { content: [{ text: reply([]) }] } }; };
  await handleQuery(second.deps);
  assert.match(userPrompt, /^1\. \[fact\] C: flash C$/m, 'C was a candidate last time but was not shown');
  assert.match(userPrompt, /^2\. \[fact\] D: flash D$/m);
  assert.doesNotMatch(userPrompt, /\] A:|\] B renamed:/, 'A (by name) and B (by uid) were shown and are left out');
  assert.ok(second.logs.some(l => /^reflash suppressed: 2 candidate\(s\)/.test(l[2])));
});

test('haiku: a flash that did not name its candidates suppresses nothing', async () => {
  const session = { activeTopics: [], pendingFlashes: [] };
  await handleQuery(harness({ session, candidates: ['A', 'B'], flashMode: 'haiku', haikuText: reply(['~ unattributed']) }).deps);
  const second = harness({ session, candidates: ['A', 'B'], flashMode: 'haiku' });
  let userPrompt;
  second.deps.callAnthropic = async (model, system, user) => { userPrompt = user; return { response: { content: [{ text: reply([]) }] } }; };
  await handleQuery(second.deps);
  assert.match(userPrompt, /\] A:/);
  assert.match(userPrompt, /\] B:/);
});

test('both: the raw neurons in the block are rows of their own, beside the flash rows', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `N${i + 1}`);
  const h = harness({ candidates: names, flashMode: 'both', haikuText: reply([{ text: '~ about N2 and N10', from: [2, 10] }]) });
  await handleQuery(h.deps);
  assert.equal(h.session.pendingFlashes.length, 1);
  const entry = h.session.pendingFlashes[0];
  const rawOnly = names.slice(0, 8).filter(n => n !== 'N2');
  assert.deepEqual(entry.flashNeurons, ['N2', 'N10', ...rawOnly], 'N2 is in a flash and in the block: one row, not two');
  assert.deepEqual(entry.flashes, ['~ about N2 and N10', '~ about N2 and N10', ...rawOnly.map(n => `flash ${n}`)]);
  assert.deepEqual(entry.sourceNeurons, names);
  assert.deepEqual(h.surfaced().map(c => c.p.names), [['N2', 'N10', ...rawOnly]], 'N9 was neither in the block nor in a flash');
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
  assert.deepEqual(entry.flashNeurons, names.slice(0, 8));
  assert.deepEqual(entry.flashes, names.slice(0, 8).map(n => `flash ${n}`), 'each raw neuron with its own line, as raw mode records it');
  assert.deepEqual(entry.sourceNeurons, names.slice(0, 8), 'a neuron that was not shown cannot take feedback');
});
