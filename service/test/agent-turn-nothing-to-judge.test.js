// With dreamer.agentTurnInsights false, Dreamer sends a turn of an agent session
// to the model only when a flash or explicit feedback is waiting for a verdict.
// Uses stubbed runCypher / callAnthropic, so no Neo4j or network is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleSummarize } from '../daemons/dreamer.js';
import { resetGates } from '../downstream-gate.js';

const EMPTY = { insights: [], updates: [], train_of_thought: [], flash_results: [] };
const tick = () => new Promise(r => setTimeout(r, 5));

function transcript(text) {
  const path = join(mkdtempSync(join(tmpdir(), 'undertow-agent-turn-')), 't.jsonl');
  writeFileSync(path, [
    { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Why did the export fail?' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
  ].map(l => JSON.stringify(l)).join('\n'));
  return path;
}

function harness({ config = {}, enabled = [] } = {}) {
  resetGates();
  const prompts = [];
  const logs = [];
  const started = [];
  const session = { activeTopics: [], pendingFlashes: [], explicitFeedback: {} };
  const run = (agentSession, text = 'The output folder is read-only.') => handleSummarize({
    req_body: { session_id: 'sess-1', transcript_path: transcript(text) },
    session,
    agentSession,
    runCypher: async () => [],
    callAnthropic: async (model, system, user) => {
      prompts.push(user);
      return { model, response: { content: [{ text: JSON.stringify(EMPTY) }], stop_reason: 'end_turn' } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: (name) => enabled.includes(name),
    getDaemonConfig: (name) => (name === 'dreamer' ? config : { schedule: 'session-end', minIntervalSeconds: 0 }),
    wonder: { prepare: async () => { started.push('wonder'); } },
    spider: { run: async () => { started.push('spider'); } },
    janitor: { run: async () => { started.push('janitor'); } },
    prowler: {},
    log: (...a) => logs.push(a),
  });
  const skipped = () => logs.filter(l => /^summarize skipped: agent session/.test(l[2])).length;
  return { run, session, prompts, started, skipped };
}

const OFF = { agentTurnInsights: false };

test('by default every agent turn is sent to the model', async () => {
  const h = harness();
  await h.run(true);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.skipped(), 0);
});

test('agentTurnInsights false: an agent turn with nothing to judge is not sent to the model', async () => {
  const h = harness({ config: OFF });
  await h.run(true);
  assert.equal(h.prompts.length, 0);
  assert.equal(h.skipped(), 1);
});

test('agentTurnInsights false: a turn of a human session is still sent', async () => {
  const h = harness({ config: OFF });
  await h.run(false);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.skipped(), 0);
});

test('agentTurnInsights false: an agent turn is sent when a flash is waiting for its verdict', async () => {
  const h = harness({ config: OFF });
  h.session.pendingFlashes.push({ turn: Date.now(), flashes: ['a flash'], sourceNeurons: ['N'], neuronDomains: { N: true }, neuronDaemons: { N: 'vector' } });
  await h.run(true);
  assert.equal(h.prompts.length, 1);
  assert.match(h.prompts[0], /a flash/);
});

test('agentTurnInsights false: a flash already judged, or older than the judging window, is nothing to judge', async () => {
  const h = harness({ config: OFF });
  h.session.pendingFlashes.push({ turn: Date.now(), judged: true, flashes: ['a'], sourceNeurons: ['N'], neuronDomains: {}, neuronDaemons: {} });
  h.session.pendingFlashes.push({ turn: Date.now() - 11 * 60 * 1000, flashes: ['b'], sourceNeurons: ['M'], neuronDomains: {}, neuronDaemons: {} });
  await h.run(true);
  assert.equal(h.prompts.length, 0);
});

test('agentTurnInsights false: an agent turn is sent when explicit feedback is waiting', async () => {
  const h = harness({ config: OFF });
  h.session.explicitFeedback.N = { verdict: 'useful' };
  await h.run(true);
  assert.equal(h.prompts.length, 1);
});

test('agentTurnInsights false: a skipped agent turn still starts Wonder, Spider and Janitor', async () => {
  const h = harness({ config: OFF, enabled: ['wonder', 'spider', 'janitor'] });
  await h.run(true);
  await tick();
  assert.equal(h.prompts.length, 0);
  assert.deepEqual([...h.started].sort(), ['janitor', 'spider', 'wonder']);
});
