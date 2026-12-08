// A turn whose model call failed on the connection is summarized later, up to
// about 45 minutes after its Stop. Its updates used to be applied whatever had
// happened to the named neuron in the meantime, so a late turn could supersede a
// newer version with older content. A retried turn now checks first.
// Stubbed runCypher / callAnthropic and a fake sleep; no Neo4j, network or timer.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize } from '../daemons/dreamer.js';
import { LLMConnectionError } from '../llm.js';

const UPDATE = { existing_name: 'Kettle cutout', flash_summary: 'Trips at 94, not 96', body: 'Measured again. It trips at 94 degrees.', reason: 'measured' };

// `connectionFailures`: how many times the model call fails before it answers.
// `newer`: what the changed-since check finds (true, false, or 'throws').
function harness({ connectionFailures, newer }) {
  const calls = [];
  const logs = [];
  let failures = connectionFailures;
  const deps = {
    req_body: { session_id: 's1' },
    session: { activeTopics: [], pendingFlashes: [{ turn: Date.now(), flashes: ['kettle cutout flash'], flashNeurons: ['Kettle cutout'], sourceNeurons: ['Kettle cutout'], neuronDomains: {}, neuronDaemons: {} }] },
    runCypher: async (q, p) => {
      calls.push({ q, p });
      if (/AS newer LIMIT 1/.test(q)) {
        if (newer === 'throws') throw new Error('read failed');
        return [{ newer }];
      }
      if (/RETURN n\.node_type AS type, n\.tier AS tier/.test(q)) return [{ type: 'fact', tier: 'T2_working', flash: 'current summary', body: 'current body', project: 'general' }];
      return [];
    },
    callAnthropic: async () => {
      if (failures-- > 0) throw new LLMConnectionError('Connection error.');
      return { model: 'claude-sonnet-5-5', response: { stop_reason: 'end_turn', content: [{ text: JSON.stringify({ insights: [], updates: [UPDATE], train_of_thought: [], flash_results: [] }) }] } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message) => logs.push({ endpoint, level, message }),
    summarizeRetry: { sleep: async () => {} }
  };
  const checks = () => calls.filter(c => /AS newer LIMIT 1/.test(c.q));
  const superseded = () => calls.some(c => /SET n\.name = \$archivedName, n\.superseded = true/.test(c.q));
  const created = () => calls.filter(c => /CREATE \(n:Neuron \{/.test(c.q)).map(c => c.p);
  return { deps, logs, checks, superseded, created };
}

test('a retried turn does not apply an update to a neuron that changed after its Stop', async () => {
  const before = Date.now();
  const h = harness({ connectionFailures: 1, newer: true });
  await handleSummarize(h.deps);
  assert.equal(h.checks().length, 1);
  const { p, q } = h.checks()[0];
  assert.equal(p.name, 'Kettle cutout');
  assert.ok(p.at >= before && p.at <= Date.now(), 'compared with the time of the Stop, not of the retry');
  assert.match(q, /n\.superseded IS NULL/);
  assert.match(q, /n\.created_at > datetime\(\{epochMillis: toInteger\(\$at\)\}\)/);
  assert.equal(h.superseded(), false, 'the newer version is left alone');
  assert.deepEqual(h.created(), [], 'and the older content is not written as an insight either');
  assert.ok(h.logs.some(l => l.level === 'warn' && l.message === "1 of 1 update(s) from a retried turn not applied: the neuron changed after the turn's Stop"));
});

test('a retried turn applies an update to a neuron that did not change', async () => {
  const h = harness({ connectionFailures: 1, newer: false });
  await handleSummarize(h.deps);
  assert.equal(h.checks().length, 1);
  assert.equal(h.superseded(), true);
});

test('a retried turn whose check cannot be read does not apply the update', async () => {
  const h = harness({ connectionFailures: 1, newer: 'throws' });
  await handleSummarize(h.deps);
  assert.equal(h.superseded(), false);
  assert.ok(h.logs.some(l => /^could not check whether a neuron changed since the turn: /.test(l.message)));
});

test('a turn that was not retried applies its update with no check', async () => {
  const h = harness({ connectionFailures: 0, newer: true });
  await handleSummarize(h.deps);
  assert.equal(h.checks().length, 0);
  assert.equal(h.superseded(), true);
});
