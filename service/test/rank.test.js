// The order candidates are put in: relevance leads, fading only nudges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuse, MAX_CURATED_CANDIDATES } from '../daemons/rank.js';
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

async function candidatesFor({ rows, flashMode = 'curated', shown = [] }) {
  let asked = null;
  const session = { activeTopics: [], pendingFlashes: shown.length ? [{ turn: Date.now(), flashNeurons: shown }] : [], currentProject: 'c:/here' };
  await handleQuery({
    req_body: { prompt: `how do we store the winter tyres ${Math.random()}`, session_id: `rank-${Math.random()}`, cwd: 'c:/here' }, session,
    runCypher: async (q) => (/'vector' AS daemon/.test(q) ? rows : []),
    callAnthropic: async (model, system, user) => { asked = { model, user }; return { response: { content: [{ text: '{"selected": []}' }] } }; },
    getEmbedding: async () => [0.1], embeddingsAvailable: () => true,
    isDaemonEnabled: () => false, getDaemonConfig: () => ({ decomposeQueries: false }), wonder: {}, prowler: {}, log: () => {}, flashMode,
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
