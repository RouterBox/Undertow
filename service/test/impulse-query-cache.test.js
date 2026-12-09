// Impulse's 60-second query cache answers a retry of the same request. It must
// not answer another session, another namespace, another folder that shares a
// long prefix, or a prompt that only starts the same: the cached answer holds
// the first request's flashes.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleQuery } from '../daemons/impulse.js';

let seq = 0;

// One query in raw mode. The keyword search returns one neuron named after
// `marker`, so the injected block shows which request an answer was built for.
async function ask({ prompt, session_id = 's1', cwd, namespace, marker }) {
  const logs = [];
  const out = await handleQuery({
    req_body: { prompt, session_id, ...(cwd ? { cwd } : {}), ...(namespace ? { namespace } : {}) },
    session: { activeTopics: [], pendingFlashes: [] },
    runCypher: async (q) => (/'keyword' AS daemon/.test(q) ? [{ name: marker, flash: `flash ${marker}`, type: 'fact', score: 1, daemon: 'keyword' }] : []),
    callAnthropic: async () => null,
    getEmbedding: async () => null, embeddingsAvailable: () => false,
    isDaemonEnabled: () => false, getDaemonConfig: () => ({ decomposeQueries: false }),
    wonder: {}, prowler: {},
    log: (...a) => logs.push(a),
    flashMode: 'raw'
  });
  return {
    block: out.responseJson.hookSpecificOutput?.additionalContext || '',
    cacheHit: logs.some(l => /^cache hit/.test(l[2]))
  };
}

const fresh = () => `which descaling interval did the workshop settle on for the kettle, case ${++seq}`;

test('the same request again within the window is answered from the cache', async () => {
  const prompt = fresh();
  const first = await ask({ prompt, cwd: '/srv/work/app', marker: 'first' });
  const again = await ask({ prompt, cwd: '/srv/work/app', marker: 'second' });
  assert.equal(first.cacheHit, false);
  assert.equal(again.cacheHit, true);
  assert.ok(again.block.includes('first:'), 'the retry gets the first answer');
});

test('another session with the same prompt and folder is not answered from the cache', async () => {
  const prompt = fresh();
  await ask({ prompt, session_id: 'session-a', cwd: '/srv/work/app', marker: 'for-a' });
  const b = await ask({ prompt, session_id: 'session-b', cwd: '/srv/work/app', marker: 'for-b' });
  assert.equal(b.cacheHit, false);
  assert.ok(b.block.includes('for-b:') && !b.block.includes('for-a:'));
});

test('another namespace is not answered from the cache, however long the folder path is', async () => {
  const prompt = fresh();
  // Longer than 50 characters: the namespace used to fall off the end of the key.
  const cwd = '/srv/work/a-rather-long-organisation-name/a-rather-long-repository-name/service';
  await ask({ prompt, cwd, namespace: 'team-a', marker: 'in-a' });
  const b = await ask({ prompt, cwd, namespace: 'team-b', marker: 'in-b' });
  assert.equal(b.cacheHit, false);
  assert.ok(b.block.includes('in-b:') && !b.block.includes('in-a:'));
});

test('two folders that share their first 50 characters are apart', async () => {
  const prompt = fresh();
  const base = '/srv/work/a-rather-long-organisation-name/a-rather-long-repository-name';
  await ask({ prompt, cwd: `${base}/service`, marker: 'service' });
  const other = await ask({ prompt, cwd: `${base}/docs`, marker: 'docs' });
  assert.equal(other.cacheHit, false);
  assert.ok(other.block.includes('docs:'));
});

test('two prompts that share their first 200 characters are apart', async () => {
  const head = `${fresh()} ${'and the reasons recorded for it at the time '.repeat(6)}`;
  assert.ok(head.length > 200);
  await ask({ prompt: `${head} for the steel kettle`, cwd: '/srv/work/app', marker: 'steel' });
  const other = await ask({ prompt: `${head} for the copper kettle`, cwd: '/srv/work/app', marker: 'copper' });
  assert.equal(other.cacheHit, false);
  assert.ok(other.block.includes('copper:'));
});
