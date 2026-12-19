// Spider does not recompute the GDS scores while the graph they were computed
// from has not changed. Stubbed runCypher: no Neo4j needed.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { recomputeGDSIfChanged, resetScoredSignatures } from '../daemons/spider.js';

// A graph as the stub sees it; `fail` names a GDS call that throws.
function stub(graph) {
  const calls = { project: 0, pagerank: 0, signature: 0 };
  const runCypher = async (q) => {
    if (/RETURN nodes, count\(s\) AS rels/.test(q)) {
      calls.signature++;
      if (graph.signatureFails) throw new Error('read failed');
      return [{ nodes: { low: graph.nodes, high: 0 }, rels: { low: graph.rels, high: 0 }, weight: graph.weight, squares: graph.weight * graph.weight }];
    }
    if (/RETURN count\(n\) AS count/.test(q)) return [{ count: { low: graph.nodes, high: 0 } }];
    if (/gds\.graph\.project/.test(q)) { calls.project++; if (graph.fail === 'project') throw new Error('boom'); return []; }
    if (/gds\.pageRank/.test(q)) { calls.pagerank++; return []; }
    return [];
  };
  return { runCypher, calls };
}
const log = () => {};

beforeEach(() => resetScoredSignatures());

test('the second run over an unchanged graph does not recompute', async () => {
  const graph = { nodes: 40, rels: 90, weight: 31.5 };
  const { runCypher, calls } = stub(graph);
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true);
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), false);
  assert.equal(calls.project, 1);
});

test('a new neuron, a new synapse or a changed weight each bring the recompute back', async () => {
  const graph = { nodes: 40, rels: 90, weight: 31.5 };
  const { runCypher, calls } = stub(graph);
  await recomputeGDSIfChanged(runCypher, log, null);
  for (const change of [() => graph.nodes++, () => graph.rels++, () => { graph.weight += 0.08; }]) {
    change();
    assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true);
    assert.equal(await recomputeGDSIfChanged(runCypher, log, null), false);
  }
  assert.equal(calls.project, 4);
});

test('a recompute that failed is tried again on the next run', async () => {
  const graph = { nodes: 40, rels: 90, weight: 31.5, fail: 'project' };
  const { runCypher, calls } = stub(graph);
  await recomputeGDSIfChanged(runCypher, log, null);
  graph.fail = null;
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true);
  assert.equal(calls.project, 2);
});

test('a signature that cannot be read never counts as unchanged', async () => {
  const graph = { nodes: 40, rels: 90, weight: 31.5, signatureFails: true };
  const { runCypher, calls } = stub(graph);
  await recomputeGDSIfChanged(runCypher, log, null);
  await recomputeGDSIfChanged(runCypher, log, null);
  assert.equal(calls.project, 2);
});

test('each namespace has its own signature', async () => {
  const graph = { nodes: 40, rels: 90, weight: 31.5 };
  const { runCypher, calls } = stub(graph);
  await recomputeGDSIfChanged(runCypher, log, null);
  assert.equal(await recomputeGDSIfChanged(runCypher, log, 'other'), true);
  assert.equal(calls.project, 2);
});
