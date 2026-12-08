// The backfill script embeds the live graph only: no held neurons, no other
// namespaces, no archived versions. The database and the provider are stubbed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { backfill } from '../backfill-embeddings.js';

const LIVE_RE = /\(\(\$ns IS NULL AND n\.namespace IS NULL\) OR n\.namespace = \$ns\) AND n\.superseded IS NULL/;

function harness({ names = ['a', 'b', 'c'], embed = async (texts) => texts.map(() => [0.1, 0.2]) } = {}) {
  const pending = [...names];
  const calls = [];
  const runCypher = async (q, p) => {
    calls.push({ q, p });
    if (/count\(n\) AS count/.test(q)) return [{ count: pending.length }];
    if (/LIMIT \$limit/.test(q)) return pending.slice(0, Number(p.limit)).map(name => ({ name, flash: 'f', body: '' }));
    if (/SET n\.embedding/.test(q)) pending.splice(pending.indexOf(p.name), 1);
    return [];
  };
  return { calls, runCypher, embed, pending };
}

test('every statement is limited to the live graph', async () => {
  const h = harness();
  const r = await backfill({ runCypher: h.runCypher, embed: h.embed, batchSize: 2, pauseMs: 0, log: () => {} });
  assert.deepEqual(r, { total: 3, processed: 3, failed: 0 });
  assert.ok(h.calls.length >= 6);
  for (const c of h.calls) {
    assert.match(c.q, LIVE_RE, 'filters to the NULL namespace and current versions');
    assert.equal(c.p.ns, null, 'the live graph, never a named namespace');
  }
  assert.equal(h.calls.filter(c => /SET n\.embedding/.test(c.q)).length, 3, 'the write is filtered too, not only the reads');
});

test('a dry run counts and writes nothing', async () => {
  const h = harness();
  const r = await backfill({ runCypher: h.runCypher, embed: h.embed, dryRun: true, log: () => {} });
  assert.deepEqual(r, { total: 3, processed: 0, failed: 0 });
  assert.equal(h.calls.length, 1);
});

test('a provider that embeds nothing ends the run instead of repeating the batch', async () => {
  const h = harness({ embed: async (texts) => texts.map(() => null) });
  const r = await backfill({ runCypher: h.runCypher, embed: h.embed, batchSize: 2, pauseMs: 0, log: () => {} });
  assert.deepEqual(r, { total: 3, processed: 0, failed: 2 });
});
