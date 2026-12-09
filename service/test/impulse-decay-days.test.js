// Impulse: the age used for decay is the whole number of days since
// last_surfaced. duration.between(a, b).days is only the days component of a
// months-plus-days duration (40 days apart gives 9), so decay wrapped back to
// zero every month; duration.inDays(a, b).days is the total.
// Stubbed runCypher: the test reads the Cypher each retrieval daemon sends.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleQuery } from '../daemons/impulse.js';

let promptSeq = 0;

async function queriesSent({ withEmbedding }) {
  const sent = [];
  await handleQuery({
    req_body: { prompt: `which proofing temperature did the bakery settle on for sourdough, run ${++promptSeq}`, session_id: 's1' },
    session: { activeTopics: ['sourdough'], pendingFlashes: [] },
    runCypher: async (q) => {
      sent.push(q);
      // A hit from the first search seeds the query-time graph expansion.
      return /'vector' AS daemon|'keyword' AS daemon/.test(q) ? [{ name: 'A', flash: 'flash A', type: 'fact', score: 1, daemon: 'x' }] : [];
    },
    callAnthropic: async () => null,
    getEmbedding: async () => (withEmbedding ? [0.1, 0.2] : null), embeddingsAvailable: () => withEmbedding,
    isDaemonEnabled: () => false, getDaemonConfig: () => ({ decomposeQueries: false }),
    wonder: {}, prowler: {},
    log: () => {},
    flashMode: 'raw'
  });
  return sent;
}

test('every decay-scored retrieval query measures age in total days', async () => {
  const sent = [...await queriesSent({ withEmbedding: true }), ...await queriesSent({ withEmbedding: false })];
  const decayQueries = sent.filter(q => /AS daysSince/.test(q));
  const daemons = new Set(decayQueries.map(q => q.match(/'([a-z-]+)' AS daemon/)?.[1]));
  assert.deepEqual([...daemons].sort(), ['graph', 'graph-query', 'keyword', 'temporal', 'vector'], 'all five decay-scored daemons ran');
  for (const q of decayQueries) {
    assert.match(q, /duration\.inDays\(\w+\.last_surfaced, datetime\(\)\)\.days AS daysSince/);
  }
  for (const q of sent) {
    assert.doesNotMatch(q, /duration\.between\(/, 'no query takes the days component of a calendar duration');
  }
});

test('every search that scores a neuron returns its project, so project scoring sees it', async () => {
  // A prompt with more than two keywords, so the contradiction search runs too.
  const sent = [...await queriesSent({ withEmbedding: true }), ...await queriesSent({ withEmbedding: false })];
  const byDaemon = new Map(sent.map(q => [q.match(/'([a-z-]+)' AS daemon/)?.[1], q]).filter(([name]) => name));
  assert.deepEqual([...byDaemon.keys()].sort(), ['contradiction', 'graph', 'graph-query', 'keyword', 'temporal', 'vector']);
  for (const [daemon, q] of byDaemon) {
    const alias = /MATCH \(seed:Neuron|MATCH \(start:Neuron/.test(q) ? 'related' : 'n';
    assert.ok(q.slice(q.lastIndexOf('RETURN')).includes(`${alias}.project AS project`), `${daemon} returns the project of the neuron it returns`);
  }
});
