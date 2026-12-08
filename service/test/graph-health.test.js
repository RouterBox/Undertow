// GET /undertow/health and /undertow/stats: the retrieval-concentration status and
// its minimum sample, and the scope of the graph-wide reads.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as health from '../graph-health.js';

const { DIVERSITY_QUERY, MIN_SURFACED_NEURONS, retrievalDiversity } = health;

test('diversity: one surfaced neuron is 100% concentration by arithmetic, not a filter bubble', () => {
  const d = retrievalDiversity({ surfacedNeurons: 1, totalSurfaced: 1, top10pctSurfaced: 1, concentration: 1.0 });
  assert.deepEqual(d, { concentration: 1, surfacedNeurons: 1, status: 'insufficient data' });
});

test('diversity: below the minimum sample no concentration alerts; at it, the thresholds apply', () => {
  assert.equal(retrievalDiversity({ surfacedNeurons: MIN_SURFACED_NEURONS - 1, concentration: 0.95 }).status, 'insufficient data');
  assert.equal(retrievalDiversity({ surfacedNeurons: MIN_SURFACED_NEURONS, concentration: 0.95 }).status, 'FILTER_BUBBLE');
  assert.equal(retrievalDiversity({ surfacedNeurons: 500, concentration: 0.8 }).status, 'WATCH', '0.8 itself is not over the line');
  assert.equal(retrievalDiversity({ surfacedNeurons: 500, concentration: 0.6 }).status, 'WATCH');
  assert.equal(retrievalDiversity({ surfacedNeurons: 500, concentration: 0.5 }).status, 'HEALTHY');
});

test('diversity: Neo4j integers are unwrapped, and a missing row is no data', () => {
  assert.deepEqual(retrievalDiversity({ surfacedNeurons: { low: 40, high: 0 }, concentration: 0.9 }), { concentration: 0.9, surfacedNeurons: 40, status: 'FILTER_BUBBLE' });
  assert.deepEqual(retrievalDiversity(undefined), { concentration: 0, surfacedNeurons: 0, status: 'insufficient data' });
});

test('diversity: the query returns how many neurons the concentration is over', () => {
  assert.match(DIVERSITY_QUERY, /size\(surfacedList\) AS surfacedNeurons/);
});

test('every graph-wide read of the health and stats routes is over the live graph only', () => {
  const queries = Object.entries(health).filter(([name]) => name.endsWith('_QUERY'));
  assert.deepEqual(queries.map(([name]) => name).sort(), ['COMMUNITY_QUERY', 'DIVERSITY_QUERY', 'GROWTH_RATIO_QUERY', 'TOP_DISMISSED_QUERY', 'TOP_PURSUED_QUERY', 'TOP_RETRIEVED_QUERY']);
  for (const [name, q] of queries) {
    assert.match(q, /MATCH \(n:Neuron\) WHERE n\.namespace IS NULL AND n\.superseded IS NULL AND /, `${name}: the same scope as the neuron count beside it`);
  }
});

test('the all-time ratio keeps its two conditions together under the live filter', () => {
  assert.match(health.GROWTH_RATIO_QUERY, /superseded IS NULL AND \(n\.times_pursued > 0 OR n\.times_dismissed > 0\)/, 'an unbracketed OR would let every dismissed neuron of any namespace back in');
});
