// A turn whose model call failed on the connection is summarized later, up to
// about 45 minutes after its Stop. Its updates used to be applied whatever had
// happened to the named neuron in the meantime, so a late turn could supersede a
// newer version with older content. A retried turn now notes which version of
// each listed neuron is live when the call first fails (its uid) and applies an
// update only if that version is still the live one. Both values come from the
// database, so no clock is compared.
// Stubbed runCypher / callAnthropic and a fake sleep; no Neo4j, network or timer.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize } from '../daemons/dreamer.js';
import { LLMConnectionError } from '../llm.js';

const UPDATE = { existing_name: 'Kettle cutout', flash_summary: 'Trips at 94, not 96', body: 'Measured again. It trips at 94 degrees.', reason: 'measured' };

// `connectionFailures`: how many times the model call fails before it answers.
// `uidAtStop` / `uidNow`: the live neuron's uid when the call first fails and
// when the retried turn is applied ('throws': the read fails; null: no such neuron).
function harness({ connectionFailures, uidAtStop = 'v1', uidNow = 'v1' }) {
  const calls = [];
  const logs = [];
  let failures = connectionFailures;
  const read = (uid, row) => {
    if (uid === 'throws') throw new Error('read failed');
    return uid === null ? [] : [row(uid)];
  };
  const deps = {
    req_body: { session_id: 's1' },
    session: { activeTopics: [], pendingFlashes: [{ turn: Date.now(), flashes: ['kettle cutout flash'], flashNeurons: ['Kettle cutout'], sourceNeurons: ['Kettle cutout'], neuronDomains: {}, neuronDaemons: {} }] },
    runCypher: async (q, p) => {
      calls.push({ q, p });
      if (/RETURN n\.name AS name, n\.uid AS uid$/.test(q.trim())) return read(uidAtStop, uid => ({ name: 'Kettle cutout', uid }));
      if (/RETURN n\.uid AS uid LIMIT 1/.test(q)) return read(uidNow, uid => ({ uid }));
      if (/RETURN n\.node_type AS type, n\.tier AS tier/.test(q)) return uidNow === null ? [] : [{ type: 'fact', tier: 'T2_working', flash: 'current summary', body: 'current body', project: 'general' }];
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
  const versionReads = () => calls.filter(c => /RETURN n\.name AS name, n\.uid AS uid$/.test(c.q.trim()));
  const checks = () => calls.filter(c => /RETURN n\.uid AS uid LIMIT 1/.test(c.q));
  const superseded = () => calls.some(c => /SET n\.name = \$archivedName, n\.superseded = true/.test(c.q));
  const created = () => calls.filter(c => /CREATE \(n:Neuron \{/.test(c.q)).map(c => c.p);
  const blocked = () => logs.some(l => l.level === 'warn' && l.message === "1 of 1 update(s) from a retried turn not applied: the neuron changed after the turn's Stop, or that could not be checked");
  return { deps, calls, logs, versionReads, checks, superseded, created, blocked };
}

test('a retried turn does not apply an update to a neuron that got a new version after its Stop', async () => {
  const h = harness({ connectionFailures: 2, uidAtStop: 'v1', uidNow: 'v2' });
  await handleSummarize(h.deps);
  assert.equal(h.versionReads().length, 1, 'versions are read once, at the first failure');
  assert.deepEqual(h.versionReads()[0].p, { names: ['Kettle cutout'], ns: null });
  assert.ok(h.calls.indexOf(h.versionReads()[0]) < h.calls.indexOf(h.checks()[0]));
  assert.equal(h.checks().length, 1);
  for (const c of [...h.versionReads(), ...h.checks()]) {
    assert.match(c.q, /n\.superseded IS NULL/);
    assert.doesNotMatch(c.q, /datetime|epochMillis/, 'no clock in the comparison');
  }
  assert.equal(h.superseded(), false, 'the newer version is left alone');
  assert.deepEqual(h.created(), [], 'and the older content is not written as an insight either');
  assert.ok(h.blocked());
});

test('a retried turn applies an update to a neuron that is still the same version', async () => {
  const h = harness({ connectionFailures: 1, uidAtStop: 'v1', uidNow: 'v1' });
  await handleSummarize(h.deps);
  assert.equal(h.checks().length, 1);
  assert.equal(h.superseded(), true);
  assert.equal(h.blocked(), false);
});

test('a retried turn does not apply an update when the version at its Stop could not be read', async () => {
  const h = harness({ connectionFailures: 1, uidAtStop: 'throws', uidNow: 'v1' });
  await handleSummarize(h.deps);
  assert.equal(h.superseded(), false);
  assert.ok(h.blocked());
  assert.ok(h.logs.some(l => /^versions of the listed neurons could not be read for the retry: /.test(l.message)));
});

test('a retried turn does not apply an update when the version now cannot be read', async () => {
  const h = harness({ connectionFailures: 1, uidAtStop: 'v1', uidNow: 'throws' });
  await handleSummarize(h.deps);
  assert.equal(h.superseded(), false);
  assert.ok(h.blocked());
  assert.ok(h.logs.some(l => /^could not check whether a neuron changed since the turn: /.test(l.message)));
});

test('a retried turn whose neuron is gone is not blocked: the update is handled as unresolved', async () => {
  const h = harness({ connectionFailures: 1, uidAtStop: 'v1', uidNow: null });
  await handleSummarize(h.deps);
  assert.equal(h.blocked(), false);
  assert.deepEqual(h.created().map(c => c.name), ['Kettle cutout'], 'kept as a new insight');
});

test('a turn that was not retried applies its update with no version read and no check', async () => {
  const h = harness({ connectionFailures: 0, uidAtStop: 'v1', uidNow: 'v2' });
  await handleSummarize(h.deps);
  assert.equal(h.versionReads().length, 0);
  assert.equal(h.checks().length, 0);
  assert.equal(h.superseded(), true);
});
