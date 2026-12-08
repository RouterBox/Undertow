// A local embedding model that failed to load is tried again after a
// cool-down, and a load that then works clears the degraded state: no restart
// needed. The transformers library is stubbed; nothing is downloaded.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  initEmbeddings, getEmbedding, getEmbeddingStatus, isAvailable, setEmbeddingReporter,
  _resetLocalEmbeddings, _resetEmbeddingHealth, _setLocalLoader,
} from '../embeddings.js';

const MINUTE = 60 * 1000;
const realNow = Date.now;
const savedProvider = process.env.EMBEDDINGS_PROVIDER;
let now;
let loads;
let reported;

// A loader that fails while `broken` is true, then yields a working extractor.
function loader(state) {
  return async () => {
    loads++;
    if (state.broken) throw new Error('model host unreachable');
    return { env: {}, pipeline: async () => async () => ({ data: Float32Array.from([0.5, 0.25]) }) };
  };
}

beforeEach(() => {
  process.env.EMBEDDINGS_PROVIDER = 'local';
  _resetLocalEmbeddings();
  _resetEmbeddingHealth();
  reported = [];
  setEmbeddingReporter((msg, level) => reported.push({ msg, level }));
  now = realNow();
  Date.now = () => now;
  loads = 0;
});

afterEach(() => {
  Date.now = realNow;
  if (savedProvider === undefined) delete process.env.EMBEDDINGS_PROVIDER; else process.env.EMBEDDINGS_PROVIDER = savedProvider;
  _resetLocalEmbeddings();
  _resetEmbeddingHealth();
});

test('inside the cool-down a failed load is not tried again', async () => {
  const state = { broken: true };
  _setLocalLoader(loader(state));
  assert.equal((await initEmbeddings({ log: () => {} })).ok, false);
  assert.equal(loads, 1);

  state.broken = false;
  now += 9 * MINUTE;
  assert.equal(await getEmbedding('hello'), null);
  assert.equal(loads, 1, 'no second load yet');
  assert.equal(getEmbeddingStatus().state, 'degraded');
});

test('after the cool-down the load is retried, and success clears the degraded state', async () => {
  const state = { broken: true };
  _setLocalLoader(loader(state));
  await initEmbeddings({ log: () => {} });
  assert.equal(getEmbeddingStatus().state, 'degraded');
  assert.equal(isAvailable(), false);

  state.broken = false;
  now += 11 * MINUTE;
  assert.deepEqual(await getEmbedding('hello'), [0.5, 0.25]);
  assert.equal(loads, 2);

  const st = getEmbeddingStatus();
  assert.equal(st.state, 'ok');
  assert.equal(st.available, true);
  assert.equal(st.error, undefined);
  assert.equal(st.reason, undefined);
  assert.equal(st.failedCalls, undefined);
  assert.equal(isAvailable(), true);
  assert.ok(reported.some(r => /recovered/.test(r.msg)), 'the recovery is reported');
});

test('a retry that fails again stays degraded and waits a full cool-down before the next', async () => {
  const state = { broken: true };
  _setLocalLoader(loader(state));
  await initEmbeddings({ log: () => {} });

  now += 11 * MINUTE;
  assert.equal(await getEmbedding('hello'), null);
  assert.equal(loads, 2);
  assert.equal(getEmbeddingStatus().state, 'degraded');
  assert.equal(getEmbeddingStatus().reason, 'model-load');

  now += 5 * MINUTE;
  assert.equal(await getEmbedding('hello'), null);
  assert.equal(loads, 2, 'the cool-down starts again from the failed retry');

  state.broken = false;
  now += 6 * MINUTE;
  assert.deepEqual(await getEmbedding('hello'), [0.5, 0.25]);
  assert.equal(loads, 3);
  assert.equal(getEmbeddingStatus().state, 'ok');
});

test('calls that arrive while a retry is loading do not each start a load', async () => {
  const state = { broken: true };
  _setLocalLoader(loader(state));
  await initEmbeddings({ log: () => {} });

  state.broken = false;
  now += 11 * MINUTE;
  const results = await Promise.all([getEmbedding('a'), getEmbedding('b'), getEmbedding('c')]);
  assert.equal(loads, 2, 'one retry');
  assert.deepEqual(results[0], [0.5, 0.25]);
});
