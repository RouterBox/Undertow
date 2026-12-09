// A failed train-of-thought write does not lose the turn's flash outcomes. The
// flash entries are closed (judged) before the writes run and the outcomes are
// applied after them, so a throw from a topic write used to end the turn in
// between: the entries were never judged again and the verdict was lost.
// Stubbed runCypher / callAnthropic; no Neo4j or network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize } from '../daemons/dreamer.js';

function harness({ failOn }) {
  const logs = [];
  let dismissals = 0;
  let topicCreates = 0;
  const entry = {
    turn: Date.now(), flashes: ['kettle flash'], sourceNeurons: ['Kettle'],
    neuronDomains: { Kettle: true }, neuronDaemons: { Kettle: 'vector' }
  };
  const deps = {
    req_body: { session_id: 's1' },
    session: { activeTopics: [], pendingFlashes: [entry] },
    runCypher: async (q) => {
      if (/times_dismissed = n\.times_dismissed \+ 1/.test(q)) dismissals++;
      const topicCreate = /CREATE \(n:Neuron \{/.test(q) && /node_type: 'topic'/.test(q);
      const topicExists = /MATCH \(n:Neuron \{name: \$name\}\)/.test(q) && /RETURN n\.name LIMIT 1/.test(q);
      if (failOn === 'create' && topicCreate) throw new Error('write failed');
      if (failOn === 'exists' && topicExists) throw new Error('read failed');
      if (topicCreate) topicCreates++;
      return [];
    },
    callAnthropic: async () => ({
      model: 'claude-sonnet-5-5',
      response: { stop_reason: 'end_turn', content: [{ text: JSON.stringify({
        insights: [], updates: [], train_of_thought: ['kettle care', 'descaling routine'],
        flash_results: [{ flash_text: 'kettle flash', status: 'dismissed' }]
      }) }] }
    }),
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message) => logs.push({ endpoint, level, message })
  };
  return { deps, entry, logs, dismissals: () => dismissals, topicCreates: () => topicCreates };
}

for (const failOn of ['create', 'exists']) {
  test(`a topic ${failOn === 'create' ? 'write' : 'lookup'} that throws is logged, and the flash outcome is still applied`, async () => {
    const h = harness({ failOn });
    await handleSummarize(h.deps); // does not throw
    assert.equal(h.entry.judged, true);
    assert.equal(h.dismissals(), 1, 'the dismissal the judge returned is applied');
    assert.ok(h.logs.some(l => l.endpoint === 'summarize' && l.level === 'error' && /^train of thought not fully written: /.test(l.message)));
    assert.deepEqual(h.deps.session.activeTopics, ['kettle care', 'descaling routine'], 'the session still gets its topics');
  });
}

test('with no failure the topics are written and the outcome applied', async () => {
  const h = harness({});
  await handleSummarize(h.deps);
  assert.equal(h.topicCreates(), 2);
  assert.equal(h.dismissals(), 1);
  assert.ok(!h.logs.some(l => l.level === 'error'));
});
