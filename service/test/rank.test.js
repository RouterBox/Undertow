// The order candidates are put in: relevance leads, fading only nudges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuse, seat, MAX_CANDIDATES, MAX_CURATED_CANDIDATES } from '../daemons/rank.js';
import { recallPredicate } from '../namespaces.js';
import { readFileSync } from 'fs';
import { handleQuery } from '../daemons/impulse.js';
import { resolveModel } from '../llm.js';

const names = (rows) => rows.map((r) => r.name);
const row = (name, liveDecay) => ({ name, flash: name, type: 'fact', liveDecay });

test('a memory two searches agree on beats one found by a single search', () => {
  const out = fuse([{ rows: [row('a'), row('both')], weight: 1 }, { rows: [row('b'), row('both')], weight: 1 }]);
  assert.equal(out[0].name, 'both');
  assert.equal(out.length, 3);
});

test('a repeated name in one list counts once, and scales do not matter', () => {
  const out = fuse([{ rows: [row('a'), { ...row('b'), score: 99 }, row('b')], weight: 1 }]);
  assert.deepEqual(names(out), ['a', 'b']);
});

test('fading breaks near ties but does not bury a clearly better match', () => {
  const rows = [row('faded', 5), ...Array.from({ length: 30 }, (_, i) => row(`fresh${i}`, 100))];
  const out = names(fuse([{ rows, weight: 1 }]));
  assert.ok(out.indexOf('faded') > 0, 'a fresh neighbour passes it');
  assert.ok(out.indexOf('faded') < 25, 'it is still in the running');
  assert.equal(fuse([{ rows: [row('gone', 0)], weight: 1 }])[0].name, 'gone', 'zero strength is not dropped');
});

test('a row keeps the first list\'s fields and takes what it lacks from the next', () => {
  const [r] = fuse([{ rows: [{ name: 'a', daemon: 'keyword', project: null }], weight: 1 }, { rows: [{ name: 'a', daemon: 'lexical', project: 'p', liveDecay: 40 }], weight: 1 }]);
  assert.equal(r.daemon, 'keyword');
  assert.equal(r.project, 'p');
  assert.equal(r.liveDecay, 40);
});

test('two places are kept for what only an indirect search found, and are given back when unused', () => {
  const d = Array.from({ length: 12 }, (_, i) => row(`d${i}`));
  const direct = new Set(names(d));
  assert.deepEqual(names(seat([...d, row('x'), row('y'), row('z')], direct, 10)), ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'x', 'y']);
  assert.equal(names(seat(d, direct, 10)).at(-1), 'd9');
  assert.deepEqual(names(seat([row('d0'), row('x'), row('y'), row('z')], direct, 10)), ['d0', 'x', 'y', 'z']);
});

async function candidatesFor({ rows, flashMode = 'curated', shown = [], wonder = [], byWord = [], namespace }) {
  let asked = null;
  const session = { activeTopics: [], pendingFlashes: shown.length ? [{ turn: Date.now(), flashNeurons: shown }] : [], currentProject: 'c:/here' };
  await handleQuery({
    req_body: { prompt: `how do we store the winter tyres ${Math.random()}`, session_id: `rank-${Math.random()}`, cwd: 'c:/here', namespace }, session,
    // The word search reads every neuron's text once, then the rows of its hits.
    runCypher: async (q, p) => (/'vector' AS daemon/.test(q) ? rows
      : /AS body/.test(q) ? byWord.map((r) => ({ name: r.name, flash: 'winter tyres', body: '' }))
        : /UNWIND \$names AS nm/.test(q) ? byWord.filter((r) => p.names.includes(r.name)) : []),
    callAnthropic: async (model, system, user) => { asked = { model, user }; return { response: { content: [{ text: flashMode === 'curated' ? '{"selected": []}' : '{"flashes": []}' }] } }; },
    getEmbedding: async () => [0.1], embeddingsAvailable: () => true,
    isDaemonEnabled: (d) => d === 'wonder' && wonder.length > 0, getDaemonConfig: () => ({ decomposeQueries: false }),
    wonder: { query: async () => wonder }, prowler: {}, log: () => {}, flashMode,
  });
  return { ...asked, listed: [...asked.user.matchAll(/^\d+\. \[fact\] (\S+):/gm)].map((m) => m[1]) };
}

test('the current project does not outrank a better match from another one', async () => {
  const { listed } = await candidatesFor({ rows: [{ ...row('elsewhere'), project: 'c:/other' }, { ...row('here'), project: 'c:/here' }] });
  assert.deepEqual(listed, ['elsewhere', 'here']);
});

test('in curated mode the model gets at most MAX_CURATED_CANDIDATES, and already shown memories take none of the places', async () => {
  const rows = Array.from({ length: MAX_CURATED_CANDIDATES + 5 }, (_, i) => row(`n${i}`));
  const { listed } = await candidatesFor({ rows, shown: ['n0', 'n1'] });
  assert.equal(listed.length, MAX_CURATED_CANDIDATES);
  assert.equal(listed[0], 'n2');
});

test('the model that picks can be set on its own', () => {
  assert.equal(resolveModel('pick', {}), resolveModel('query', {}));
  assert.equal(resolveModel('pick', { UNDERTOW_PICK_MODEL: 'some-model' }), 'some-model');
  assert.equal(resolveModel('query', { UNDERTOW_PICK_MODEL: 'some-model' }), resolveModel('query', {}));
});

test('both direct searches count, meaning more than words', async () => {
  // The word index is kept per namespace: its own, so no other test's is used.
  const { listed } = await candidatesFor({ rows: [row('meaning'), row('agreed')], byWord: [row('agreed'), row('words')], namespace: 'words' });
  assert.deepEqual(listed, ['agreed', 'meaning', 'words']);
});

test('what Wonder prepared reaches the model although the direct searches fill the list', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => row(`n${i}`));
  const { listed } = await candidatesFor({ rows, wonder: [{ name: 'prepared', flash: 'x', type: 'fact', daemon: 'wonder' }] });
  assert.equal(listed.length, MAX_CURATED_CANDIDATES);
  assert.equal(listed.at(-1), 'prepared');
});

test('the other modes give the model up to MAX_CANDIDATES', async () => {
  const { listed } = await candidatesFor({ rows: Array.from({ length: 40 }, (_, i) => row(`n${i}`)), flashMode: 'haiku' });
  assert.equal(listed.length, MAX_CANDIDATES);
});

test('curated mode asks the picking model', async () => {
  process.env.UNDERTOW_PICK_MODEL = 'picker';
  try {
    assert.equal((await candidatesFor({ rows: [row('a')] })).model, 'picker');
    assert.notEqual((await candidatesFor({ rows: [row('a')], flashMode: 'haiku' })).model, 'picker');
  } finally { delete process.env.UNDERTOW_PICK_MODEL; }
});

test('a demoted neuron is marked, and no recall search may bring it up', () => {
  assert.match(recallPredicate('n'), /n\.demoted IS NULL/);
  assert.match(readFileSync(new URL('../server.js', import.meta.url), 'utf8'), /SET n\.tier = 'T3_archive'[^\n]*n\.demoted = true/);
  for (const f of ['impulse', 'lexical', 'wonder']) {
    const code = readFileSync(new URL(`../daemons/${f}.js`, import.meta.url), 'utf8');
    assert.doesNotMatch(code, /livePredicate\(/, `${f}.js searches with recallPredicate`);
    assert.match(code, /recallPredicate\(|n\.demoted IS NULL/, f);
  }
});
