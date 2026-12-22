// Train of thought links topics that already are neurons and creates none, and a
// failed link does not lose the turn's flash outcomes, which are applied after it.
// Stubbed runCypher / callAnthropic; no Neo4j or network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize } from '../daemons/dreamer.js';

function harness({ failLink = false, train = ['kettle care', 'descaling routine'] } = {}) {
  const logs = [];
  let dismissals = 0;
  let creates = 0;
  let links = 0;
  const entry = {
    turn: Date.now(), flashes: ['kettle flash'], sourceNeurons: ['Kettle'],
    neuronDomains: { Kettle: true }, neuronDaemons: { Kettle: 'vector' }
  };
  const deps = {
    req_body: { session_id: 's1' },
    session: { activeTopics: [], pendingFlashes: [entry] },
    runCypher: async (q) => {
      if (/times_dismissed = n\.times_dismissed \+ 1/.test(q)) dismissals++;
      if (/CREATE \(n:Neuron/.test(q)) creates++;
      if (/edge_type: 'temporal'/.test(q)) {
        links++;
        if (failLink) throw new Error('write failed');
      }
      return [];
    },
    callAnthropic: async () => ({
      model: 'claude-sonnet-5-6',
      response: { stop_reason: 'end_turn', content: [{ text: JSON.stringify({
        insights: [], updates: [], train_of_thought: train,
        flash_results: [{ flash_text: 'kettle flash', status: 'dismissed' }]
      }) }] }
    }),
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message) => logs.push({ endpoint, level, message })
  };
  return { deps, entry, logs, dismissals: () => dismissals, creates: () => creates, links: () => links };
}

test('a link that throws is logged, and the flash outcome is still applied', async () => {
  const h = harness({ failLink: true });
  await handleSummarize(h.deps); // does not throw
  assert.equal(h.entry.judged, true);
  assert.equal(h.dismissals(), 1, 'the dismissal the judge returned is applied');
  assert.ok(h.logs.some(l => l.endpoint === 'summarize' && l.level === 'warn' && /^train of thought link not written: /.test(l.message)));
  assert.deepEqual(h.deps.session.activeTopics, ['kettle care', 'descaling routine'], 'the session still gets its topics');
});

test('topics are linked, no empty topic neuron is created, and the outcome is applied', async () => {
  const h = harness();
  await handleSummarize(h.deps);
  assert.equal(h.links(), 1);
  assert.equal(h.creates(), 0);
  assert.equal(h.dismissals(), 1);
  assert.ok(!h.logs.some(l => l.level === 'error'));
});

test('a train of thought that is not a list is ignored, and the flash outcome is still applied', async () => {
  const h = harness({ train: 'kettle care then descaling' });
  await handleSummarize(h.deps); // does not throw
  assert.equal(h.links(), 0);
  assert.equal(h.dismissals(), 1);
  assert.deepEqual(h.deps.session.activeTopics, []);
});
