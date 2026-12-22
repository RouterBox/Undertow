// Spider does not recompute the GDS scores while the graph they were computed
// from has not changed. Stubbed runCypher: no Neo4j needed, except for the last
// test, which reads (never writes) a real one when UNDERTOW_TEST_NEO4J_PASS is set.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import neo4j from 'neo4j-driver';

import { recomputeGDSIfChanged, gdsSignature, resetScoredSignatures } from '../daemons/spider.js';

const md5 = (list) => createHash('md5').update(JSON.stringify(list)).digest('hex');

// A graph as the stub sees it: neuron uids and synapses [from, to, weight].
// It answers the signature query the way the Cypher does: both lists sorted, then hashed.
function stub(graph) {
  const calls = { project: 0, pagerank: 0 };
  const runCypher = async (q) => {
    if (/apoc\.util\.md5\(nodes\) AS nodeHash/.test(q)) {
      if (graph.signatureFails) throw new Error('read failed');
      const nodes = [...graph.nodes].sort();
      const rels = graph.rels.map(([a, b, w]) => `${a}>${b}=${w}`).sort();
      return [{ nodes: { low: nodes.length, high: 0 }, rels: { low: rels.length, high: 0 }, nodeHash: md5(nodes), relHash: md5(rels) }];
    }
    if (/RETURN count\(n\) AS count/.test(q)) return [{ count: { low: graph.nodes.length + 20, high: 0 } }];
    if (/gds\.graph\.project/.test(q)) { calls.project++; if (graph.fail === 'project') throw new Error('boom'); return []; }
    if (/gds\.pageRank/.test(q)) { calls.pagerank++; if (graph.fail === 'pagerank') throw new Error('boom'); return []; }
    return [];
  };
  return { runCypher, calls };
}
const fresh = (extra = {}) => ({ nodes: ['a', 'b', 'c', 'd'], rels: [['a', 'b', 0.5], ['b', 'c', 0.5], ['c', 'd', 0.3]], ...extra });
const log = () => {};

beforeEach(() => resetScoredSignatures());

test('the second run over an unchanged graph does not recompute', async () => {
  const { runCypher, calls } = stub(fresh());
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true);
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), false);
  assert.equal(calls.project, 1);
});

test('a new neuron, a new synapse or a changed weight each bring the recompute back', async () => {
  const graph = fresh();
  const { runCypher, calls } = stub(graph);
  await recomputeGDSIfChanged(runCypher, log, null);
  for (const change of [() => graph.nodes.push('e'), () => graph.rels.push(['d', 'e', 0.5]), () => { graph.rels[0][2] = 0.58; }]) {
    change();
    assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true);
    assert.equal(await recomputeGDSIfChanged(runCypher, log, null), false);
  }
  assert.equal(calls.project, 4);
});

test('a change that leaves every count and the weight total alone still brings the recompute back', async () => {
  const graph = fresh();
  const { runCypher, calls } = stub(graph);
  await recomputeGDSIfChanged(runCypher, log, null);

  // One neuron deleted and another ingested: 4 neurons before and after.
  graph.nodes = ['a', 'b', 'c', 'x'];
  graph.rels = [['a', 'b', 0.5], ['b', 'c', 0.5], ['c', 'x', 0.3]];
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true, 'a swapped neuron');
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), false);

  // A synapse moved to another neuron at the same weight: 3 synapses, same total.
  graph.rels = [['a', 'b', 0.5], ['a', 'c', 0.5], ['c', 'x', 0.3]];
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true, 'a rewired synapse');

  // Two weights swapped: same total, same sum of squares.
  graph.rels = [['a', 'b', 0.3], ['a', 'c', 0.5], ['c', 'x', 0.5]];
  assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true, 'two weights swapped');
  assert.equal(calls.project, 4);
});

test('a recompute in which any step failed is tried again on the next run', async () => {
  for (const step of ['project', 'pagerank']) {
    resetScoredSignatures();
    const graph = fresh({ fail: step });
    const { runCypher, calls } = stub(graph);
    await recomputeGDSIfChanged(runCypher, log, null);
    graph.fail = null;
    assert.equal(await recomputeGDSIfChanged(runCypher, log, null), true, `after a failed ${step}`);
    assert.equal(calls.project, 2);
  }
});

test('a signature that cannot be read never counts as unchanged, and says so in the log', async () => {
  const { runCypher, calls } = stub(fresh({ signatureFails: true }));
  const logs = [];
  await recomputeGDSIfChanged(runCypher, (...a) => logs.push(a), null);
  await recomputeGDSIfChanged(runCypher, (...a) => logs.push(a), null);
  assert.equal(calls.project, 2);
  const warns = logs.filter(l => l[1] === 'warn' && /GDS signature query failed/.test(l[2]));
  assert.equal(warns.length, 2);
  assert.match(warns[0][2], /read failed/);
});

test('each namespace has its own signature', async () => {
  const { runCypher, calls } = stub(fresh());
  await recomputeGDSIfChanged(runCypher, log, null);
  assert.equal(await recomputeGDSIfChanged(runCypher, log, 'other'), true);
  assert.equal(calls.project, 2);
});

// The signature query itself, on a real Neo4j with APOC. Read-only: it runs in
// a namespace that holds nothing, and in a read transaction.
test('the signature query runs on Neo4j and is the same twice', async (t) => {
  // A test database of its own: never the NEO4J_* the service uses, which may be a live graph.
  const PASS = process.env.UNDERTOW_TEST_NEO4J_URI && process.env.UNDERTOW_TEST_NEO4J_PASS;
  if (!PASS) return t.skip('no Neo4j reachable (set UNDERTOW_TEST_NEO4J_URI and _PASS to run)');
  const driver = neo4j.driver(process.env.UNDERTOW_TEST_NEO4J_URI,
    neo4j.auth.basic(process.env.UNDERTOW_TEST_NEO4J_USER || 'neo4j', PASS), { connectionTimeout: 3000 });
  try {
    const runCypher = async (q, p = {}) => (await driver.executeQuery(q, p, { routing: neo4j.routing.READ })).records.map(r => r.toObject());
    try { await runCypher('RETURN apoc.util.md5(["x"]) AS h'); } catch { return t.skip('no Neo4j with APOC reachable'); }
    const empty = await gdsSignature(runCypher, 'test-gds-signature-empty-namespace');
    assert.match(empty, /^0\|0\|[0-9a-f]{32}\|[0-9a-f]{32}$/);
    assert.equal(await gdsSignature(runCypher, 'test-gds-signature-empty-namespace'), empty);
  } finally {
    await driver.close();
  }
});
