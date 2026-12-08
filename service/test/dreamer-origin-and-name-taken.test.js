// Two traces Dreamer used to leave out.
// - An insight from a turn of unknown origin whose name a live or held neuron
//   already has was skipped with no counter and no log line.
// - A train-of-thought topic neuron carried no origin, so one written by an
//   agent session could not be told from one written by a person's.
// Stubbed runCypher / callAnthropic; no Neo4j or network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize } from '../daemons/dreamer.js';
import { heldCounters } from '../held.js';

function harness({ reply, taken = [], ...flags }) {
  const calls = [];
  const logs = [];
  const deps = {
    req_body: { session_id: 'session-1' },
    session: { activeTopics: [], pendingFlashes: [] },
    runCypher: async (q, p) => {
      calls.push({ q, p });
      if (/RETURN n\.name LIMIT 1/.test(q) && taken.includes(p.name)) return [{ 'n.name': p.name }];
      return [];
    },
    callAnthropic: async () => ({ model: 'claude-sonnet-5-5', response: { stop_reason: 'end_turn', content: [{ text: JSON.stringify({ insights: [], updates: [], train_of_thought: [], flash_results: [], ...reply }) }] } }),
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message) => logs.push({ endpoint, level, message }),
    ...flags
  };
  const created = () => calls.filter(c => /CREATE \(n:Neuron \{/.test(c.q));
  return { deps, logs, created };
}

const INSIGHT = { name: 'Kettle descaling', node_type: 'insight', flash_summary: 'Descale the kettle monthly.', body: 'Limescale builds up in a month. Citric acid clears it.' };

test('an unknown-origin insight whose name is taken is counted and logged, without its name', async () => {
  const before = heldCounters().skippedNameTaken;
  const h = harness({ reply: { insights: [INSIGHT] }, taken: ['Kettle descaling'], holdUnknown: true });
  await handleSummarize(h.deps);
  assert.equal(h.created().length, 0);
  assert.equal(heldCounters().skippedNameTaken - before, 1);
  const line = h.logs.find(l => /not written: a neuron already has its name/.test(l.message));
  assert.ok(line, 'a log line says so');
  assert.equal(line.message, 'insight (unknown origin) not written: a neuron already has its name');
  assert.ok(!h.logs.some(l => l.message.includes('Kettle descaling')), 'the name is not logged');
});

test('an agent-session insight whose name is taken is still counted, and now logged by kind', async () => {
  const before = heldCounters().skippedNameTaken;
  const h = harness({ reply: { insights: [{ ...INSIGHT, kind: 'procedure' }] }, taken: ['Kettle descaling'], agentSession: true });
  await handleSummarize(h.deps);
  assert.equal(heldCounters().skippedNameTaken - before, 1);
  assert.ok(h.logs.some(l => l.message === 'insight (procedure) not written: a neuron already has its name'));
});

test("a person's insight whose name is taken is skipped as before: no counter, no line", async () => {
  const before = heldCounters().skippedNameTaken;
  const h = harness({ reply: { insights: [INSIGHT] }, taken: ['Kettle descaling'] });
  await handleSummarize(h.deps);
  assert.equal(h.created().length, 0);
  assert.equal(heldCounters().skippedNameTaken - before, 0);
  assert.ok(!h.logs.some(l => /already has its name/.test(l.message)));
});

for (const [flags, kind] of [[{}, 'human'], [{ agentSession: true }, 'agent'], [{ holdUnknown: true }, 'unknown']]) {
  test(`topic neurons record their origin: ${kind} session`, async () => {
    const h = harness({ reply: { train_of_thought: ['kettle care', 'descaling routine'] }, ...flags });
    await handleSummarize(h.deps);
    const topics = h.created().filter(c => /node_type: 'topic'/.test(c.q));
    assert.equal(topics.length, 2);
    for (const t of topics) {
      assert.match(t.q, /origin_session: \$originSession, origin_kind: \$originKind/);
      assert.equal(t.p.originSession, 'session-1');
      assert.equal(t.p.originKind, kind);
    }
  });
}
