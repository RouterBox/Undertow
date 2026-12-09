// A daemon setting missing from the config falls back to a value in the
// daemon's own code. That value must be the shipped default, so a daemon
// behaves the same whether the key comes from daemon-config.default.json or
// not (a local block that replaces the daemon's, or a defaults file that
// cannot be read). fetch and the database are stubbed.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';

import spider from '../daemons/spider.js';
import prowler from '../daemons/prowler.js';
import { loadConfig, getConfig, DEFAULT_CONFIG_PATH } from '../daemons/loader.js';

await loadConfig();
const shipped = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf8')).daemons;

const saved = { fetch: globalThis.fetch, brave: process.env.BRAVE_API_KEY };
afterEach(() => {
  globalThis.fetch = saved.fetch;
  if (saved.brave === undefined) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = saved.brave;
  return loadConfig();
});

test('Spider: a full sweep with no maxSweepEdges set stops at the shipped default', async () => {
  const limit = shipped.spider.maxSweepEdges;
  // 100 neurons in batches of 25, three passes: far more pairs than the limit.
  getConfig().daemons.spider = { enabled: true, precomputeGDS: false };
  const neurons = Array.from({ length: 100 }, (_, i) => ({ eid: `e${i}`, name: `n${i}`, type: 'fact', flash: 'f', body: 'b' }));
  const allPairs = [];
  for (let s = 1; s <= 25; s++) for (let t = s + 1; t <= 25; t++) allPairs.push({ source: s, target: t, edge_type: 'associative', weight: 0.5 });
  const reply = { response: { content: [{ text: JSON.stringify({ edges: allPairs }) }] } };
  const runCypher = async (q) => {
    if (/RETURN elementId\(n\) AS eid/.test(q)) return neurons;
    if (/CREATE \(a\)-\[:SYNAPSE/.test(q)) return [{ created: 1 }];
    return [];
  };
  const r = await spider.runFullSweep({ runCypher, callAnthropic: async () => reply, config: {}, log: () => {}, namespace: 'test-fallback' });
  assert.equal(r.edgesCreated, limit);
});

test('Prowler: with no maxSearchesPerSession set, a session gets the shipped default number of searches', async () => {
  const limit = shipped.prowler.maxSearchesPerSession;
  getConfig().daemons.prowler = { enabled: true };
  process.env.BRAVE_API_KEY = 'test-key';
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return { ok: true, json: async () => ({ web: { results: [{ title: 't', description: 'd', url: 'https://example.com' }] } }) };
  };
  const prompt = 'What is the canary rollout strategy and how does it compare with the alternative approaches that other teams commonly recommend for this kind of work?';
  const ask = (researchCount) => prowler.query({ prompt, keywords: prompt.toLowerCase().split(/\W+/), session: { researchCount }, config: {}, log: () => {} });
  assert.equal((await ask(limit - 1)).length, 1, 'the last search allowed');
  assert.deepEqual(await ask(limit), [], 'none after that');
  assert.equal(calls, 1);
});
