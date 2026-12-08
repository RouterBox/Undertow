// GET /undertow/health: the retrieval-concentration status and its minimum sample.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DIVERSITY_QUERY, MIN_SURFACED_NEURONS, retrievalDiversity } from '../graph-health.js';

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
