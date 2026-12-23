// Vector search: the index returns its top K over every embedded node, so
// nodes that are not live (held, other namespaces, superseded) used to take
// slots before the live filter ran. Each search now over-fetches, filters to
// live, then caps at its original K. No Neo4j or network is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import { vectorTopK, livePredicate, VECTOR_OVERFETCH } from '../namespaces.js';
import { handleQuery } from '../daemons/impulse.js';

const DAEMONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'daemons');

// Position checks: the index is asked for k * VECTOR_OVERFETCH, and the cap to
// k comes after the live filter.
function assertOverfetchThenCap(q, k) {
  const fetched = Number(q.match(/queryNodes\('neuron_embedding', (\d+), \$embedding\)/)?.[1]);
  assert.equal(fetched, k * VECTOR_OVERFETCH, `index asked for ${fetched}, want ${k * VECTOR_OVERFETCH}`);
  const filter = q.indexOf('superseded IS NULL');
  const cap = q.indexOf(`ORDER BY vectorScore DESC LIMIT ${k}`);
  assert.ok(filter > 0, 'live filter present');
  assert.ok(cap > filter, `cap to ${k} comes after the live filter`);
}

test('vectorTopK over-fetches from the index and caps at k after the filter', () => {
  assert.ok(VECTOR_OVERFETCH > 1);
  assertOverfetchThenCap(vectorTopK(25, livePredicate('n')), 25);
  assertOverfetchThenCap(vectorTopK(15, 'n.namespace IS NULL AND n.superseded IS NULL'), 15);
});

test('impulse: the main vector search and each sub-query search filter to live before capping', async () => {
  const calls = [];
  const deps = {
    req_body: {
      prompt: 'Which thermostat did we fit to the kettle in the workshop, and then who decided the boiler pressure limit after the valve failed during the spring test run?',
      session_id: 'topk-1'
    },
    session: { activeTopics: [], pendingFlashes: [] },
    runCypher: async (q, p) => { calls.push({ q, p }); return []; },
    callAnthropic: async () => ({ response: { content: [{ text: JSON.stringify({ queries: ['kettle thermostat model', 'boiler pressure limit decision'] }) }] } }),
    getEmbedding: async () => [0.1, 0.2, 0.3], embeddingsAvailable: () => true,
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, prowler: {},
    log: () => {},
    flashMode: 'raw'
  };
  await handleQuery(deps);

  const main = calls.filter(c => /'vector' AS daemon/.test(c.q));
  assert.equal(main.length, 1);
  assertOverfetchThenCap(main[0].q, 25);
  assert.ok(main[0].q.indexOf('LIMIT 25') < main[0].q.indexOf('liveDecay'), 'capped before decay scoring');
  assert.doesNotMatch(main[0].q, /liveDecay >/, 'a faded memory is still found');

  const sub = calls.filter(c => /'subquery' AS daemon/.test(c.q) && /queryNodes/.test(c.q));
  assert.equal(sub.length, 2);
  for (const c of sub) {
    assertOverfetchThenCap(c.q, 10);
    assert.match(c.q, /WHERE vectorScore > 0\.5/, 'threshold unchanged');
    assert.match(c.q, /ORDER BY score DESC LIMIT 4/, 'final limit unchanged');
  }
});

test('no daemon queries the vector index directly (it would skip the over-fetch)', () => {
  for (const f of readdirSync(DAEMONS).filter(f => f.endsWith('.js'))) {
    assert.doesNotMatch(readFileSync(join(DAEMONS, f), 'utf8'), /db\.index\.vector\.queryNodes/, `${f} calls queryNodes directly; use vectorTopK`);
  }
});

test('wonder: pre-warm search goes through vectorTopK with K=15 and keeps its threshold', () => {
  const src = readFileSync(join(DAEMONS, 'wonder.js'), 'utf8');
  assert.match(src, /\$\{vectorTopK\(15, 'n\.namespace IS NULL AND n\.superseded IS NULL AND n\.demoted IS NULL'\)\}\s+WHERE vectorScore > 0\.3/);
});
