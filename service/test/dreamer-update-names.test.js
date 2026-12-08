// A correction to an injected flash is returned by the summarizer as an update,
// and an update is applied by exact neuron name. Two things are checked here:
// the summarizer is given the names of the neurons behind the flashes (most
// flash lines do not carry one), and an update whose name still matches no
// live neuron is not dropped in silence: it is kept as a new insight and the
// count is logged.
// Stubbed runCypher / callAnthropic; no Neo4j or network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize, SUMMARIZE_SYSTEM_PROMPT } from '../daemons/dreamer.js';

// `live` holds the names the stub graph has. `entries` are the flash entries.
function harness({ entries = [], updates = [], insights = [], live = [], agentSession = false } = {}) {
  const calls = [];
  const logs = [];
  const prompts = [];
  const deps = {
    req_body: { session_id: 's1' },
    session: { activeTopics: [], pendingFlashes: entries },
    runCypher: async (q, p) => {
      calls.push({ q, p });
      // supersede.js reads the live neuron first.
      if (/RETURN n\.node_type AS type, n\.tier AS tier/.test(q)) {
        return live.includes(p.name) ? [{ type: 'fact', tier: 'T2_working', flash: 'old summary', body: 'old body', project: 'general' }] : [];
      }
      return [];
    },
    callAnthropic: async (model, system, prompt) => {
      prompts.push(prompt);
      return { model: 'claude-sonnet-5-5', response: { stop_reason: 'end_turn', content: [{ text: JSON.stringify({ insights, updates, train_of_thought: [], flash_results: [] }) }] } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message) => logs.push({ endpoint, level, message }),
    agentSession
  };
  const created = () => calls.filter(c => /CREATE \(n:Neuron \{/.test(c.q)).map(c => c.p);
  return { deps, calls, logs, prompts, created };
}

const NOW = Date.now();
// As Impulse records them: a synthesized flash with only its candidates, and a
// raw flash with its own neuron.
const synthesized = { turn: NOW, flashes: ['~ the kettle cutout trips just under the boil'], sourceNeurons: ['Kettle cutout', 'Descaling routine'], neuronDomains: {}, neuronDaemons: {} };
const perFlash = { turn: NOW, flashes: ['Rest two minutes off the boil'], flashNeurons: ['Kettle rest'], sourceNeurons: ['Kettle rest'], neuronDomains: {}, neuronDaemons: {} };

test('the summarizer is given the names of the neurons behind the flashes', async () => {
  const h = harness({ entries: [synthesized, perFlash] });
  await handleSummarize(h.deps);
  const prompt = h.prompts[0];
  assert.match(prompt, /Existing neurons these flashes were drawn from \(exact names, for "updates" and "connections"\):\n- Kettle cutout\n- Descaling routine\n- Kettle rest\n/);
  // The flash lines themselves are unchanged: the judge echoes them back.
  assert.ok(prompt.includes(`Flashes that were injected this turn:\n${synthesized.flashes[0]}\n${perFlash.flashes[0]}\n`));
});

test('with no flashes no list is sent, and the prompt says what to do without one', async () => {
  const h = harness();
  await handleSummarize(h.deps);
  assert.ok(!h.prompts[0].includes('Existing neurons'));
  assert.match(SUMMARIZE_SYSTEM_PROMPT, /existing_name must be the neuron's exact name, taken from the list of existing neurons/);
  assert.match(SUMMARIZE_SYSTEM_PROMPT, /do not guess a name: return the corrected knowledge as a new insight/);
});

test('an agent session, which makes no updates, is sent no names', async () => {
  const h = harness({ entries: [synthesized], agentSession: true });
  await handleSummarize(h.deps);
  assert.ok(!h.prompts[0].includes('Existing neurons'));
});

test('an update that names a live neuron supersedes it and writes no extra insight', async () => {
  const h = harness({ live: ['Kettle cutout'], updates: [{ existing_name: 'Kettle cutout', flash_summary: 'Trips at 94, not 96', body: 'Measured again. It trips at 94 degrees.', reason: 'measured' }] });
  await handleSummarize(h.deps);
  const created = h.created();
  assert.equal(created.length, 1);
  assert.equal(created[0].name, 'Kettle cutout');
  assert.ok(h.calls.some(c => /SET n\.name = \$archivedName, n\.superseded = true/.test(c.q)), 'the old version is archived');
  assert.ok(!h.logs.some(l => /not applied/.test(l.message)));
});

test('an update whose name matches no live neuron is kept as a new insight, and the count is logged without content', async () => {
  const h = harness({
    live: ['Kettle cutout'],
    updates: [
      { existing_name: 'Kettle cutout temperature', flash_summary: 'Trips at 94, not 96', body: 'Measured again. It trips at 94 degrees.', reason: 'measured' },
      { existing_name: 'Kettle cutout', flash_summary: 'Resets after two minutes', body: 'Timed it. The cutout resets after two minutes.', reason: 'timed' }
    ]
  });
  await handleSummarize(h.deps);
  const created = h.created();
  assert.deepEqual(created.map(c => c.name).sort(), ['Kettle cutout', 'Kettle cutout temperature']);
  const kept = created.find(c => c.name === 'Kettle cutout temperature');
  assert.equal(kept.flash, 'Trips at 94, not 96');
  assert.equal(kept.body, 'Measured again. It trips at 94 degrees.');
  assert.equal(kept.type, 'fact');
  assert.ok(!h.calls.some(c => c.p?.archivedName?.startsWith('Kettle cutout temperature')), 'nothing was archived for it');
  const line = h.logs.find(l => /not applied/.test(l.message));
  assert.deepEqual({ endpoint: line.endpoint, level: line.level, message: line.message },
    { endpoint: 'summarize', level: 'warn', message: '1 of 2 update(s) not applied: no live neuron has the name given; kept as new insight(s)' });
});

test('an unresolved update with nothing usable in it is reported by the insight check, and a malformed one does not throw', async () => {
  const h = harness({ updates: [{ flash_summary: 'No name at all', body: 'A body.' }, null, 'text'] });
  await handleSummarize(h.deps);
  assert.equal(h.created().length, 0);
  assert.ok(h.logs.some(l => l.message === 'insight not written: it has no name'));
});
