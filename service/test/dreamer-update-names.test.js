// A correction to an injected flash is returned by the summarizer as an update,
// and an update is applied by exact neuron name. Checked here:
// - the summarizer is given the names of the neurons the flashes show, and only
//   those: never the candidates a synthesized flash was written from;
// - an update is applied only to a neuron whose name was listed, so a guessed
//   name that happens to match a live neuron does not replace it;
// - an update that is not applied is not dropped in silence: it is kept as a
//   new insight and the count is logged.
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
      // The insight loop asks whether the name is taken.
      if (/RETURN n\.name LIMIT 1/.test(q)) return live.includes(p.name) ? [{ 'n.name': p.name }] : [];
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

// An entry that records the neuron of each flash, for the names given.
const shows = (...names) => ({ turn: NOW, flashes: names.map(n => `flash about ${n}`), flashNeurons: names, sourceNeurons: names, neuronDomains: {}, neuronDaemons: {} });
const archived = (h) => h.calls.some(c => /SET n\.name = \$archivedName, n\.superseded = true/.test(c.q));

test('the summarizer is given the names of the neurons the flashes show, and not the candidates of a synthesized flash', async () => {
  const h = harness({ entries: [synthesized, perFlash] });
  await handleSummarize(h.deps);
  const prompt = h.prompts[0];
  assert.match(prompt, /Existing neurons these flashes show \(exact names, for "updates" and "connections"\):\n- Kettle rest\n\nAnalyze/);
  assert.ok(!prompt.includes('- Kettle cutout') && !prompt.includes('- Descaling routine'), 'candidates are not listed');
  // The flash lines themselves are unchanged: the judge echoes them back.
  assert.ok(prompt.includes(`Flashes that were injected this turn:\n${synthesized.flashes[0]}\n${perFlash.flashes[0]}\n`));
});

test('synthesized flashes only: no names are sent, and an update that names a candidate does not supersede it', async () => {
  const h = harness({
    entries: [synthesized], live: ['Kettle cutout', 'Descaling routine'],
    updates: [{ existing_name: 'Kettle cutout', flash_summary: 'Trips at 94, not 96', body: 'Measured again. It trips at 94 degrees.', reason: 'measured' }]
  });
  await handleSummarize(h.deps);
  assert.ok(!h.prompts[0].includes('Existing neurons'), 'no list in the prompt');
  assert.equal(archived(h), false, 'the live neuron is not archived');
  assert.ok(!h.calls.some(c => /RETURN n\.node_type AS type, n\.tier AS tier/.test(c.q)), 'supersession is not even attempted');
  assert.deepEqual(h.created(), [], 'and nothing is written over its name');
  assert.ok(!h.logs.some(l => /^SUPERSEDED/.test(l.message)));
});

test('a name that cannot be listed on one line and copied back exactly is left out', async () => {
  const h = harness({ entries: [shows('Kettle rest', 'Two\nlines', `Long ${'x'.repeat(200)}`, ' padded ', '')] });
  await handleSummarize(h.deps);
  assert.match(h.prompts[0], /exact names, for "updates" and "connections"\):\n- Kettle rest\n\nAnalyze/);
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
  const h = harness({ entries: [shows('Kettle cutout')], live: ['Kettle cutout'], updates: [{ existing_name: 'Kettle cutout', flash_summary: 'Trips at 94, not 96', body: 'Measured again. It trips at 94 degrees.', reason: 'measured' }] });
  await handleSummarize(h.deps);
  const created = h.created();
  assert.equal(created.length, 1);
  assert.equal(created[0].name, 'Kettle cutout');
  assert.equal(archived(h), true, 'the old version is archived');
  assert.ok(!h.logs.some(l => /not applied/.test(l.message)));
});

test('an update whose name matches no live neuron is kept as a new insight, and the count is logged without content', async () => {
  const h = harness({
    entries: [shows('Kettle cutout')], live: ['Kettle cutout'],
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
    { endpoint: 'summarize', level: 'warn', message: "1 of 2 update(s) not applied (the name given was not a listed neuron's, or no live neuron has it): 1 kept as new insight(s)" });
});

test('an unresolved update with nothing usable in it is reported by the insight check, and a malformed one does not throw', async () => {
  const h = harness({ updates: [{ flash_summary: 'No name at all', body: 'A body.' }, null, 'text'] });
  await handleSummarize(h.deps);
  assert.equal(h.created().length, 0);
  assert.ok(h.logs.some(l => l.message === 'insight not written: it has no name'));
});

const CORRECTION = { flash_summary: 'The kettle cutout trips at 94 degrees, not 96', body: 'Measured the kettle cutout again with a probe. It trips at 94 degrees, two below the label.', reason: 'measured' };
const notApplied = (h) => h.logs.filter(l => /update\(s\) not applied/.test(l.message)).map(l => l.message.split('): ')[1]);

test('the same correction coming back under another guessed name is not written a second time', async () => {
  const session = { activeTopics: [], pendingFlashes: [] };
  const first = harness({ updates: [{ existing_name: 'Kettle cutout temperature', ...CORRECTION }] });
  first.deps.session = session;
  await handleSummarize(first.deps);
  assert.deepEqual(first.created().map(c => c.name), ['Kettle cutout temperature']);

  // A later turn of the same session: the same knowledge, reworded, another name.
  const second = harness({ updates: [{ existing_name: 'Cutout trip point', flash_summary: 'Kettle cutout trips at 94 degrees', body: 'The kettle cutout trips at 94 degrees when measured with a probe, two below the 96 on the label.', reason: 'again' }] });
  second.deps.session = session;
  await handleSummarize(second.deps);
  assert.deepEqual(second.created(), [], 'no near-duplicate');
  assert.deepEqual(notApplied(second), ['1 not written, a repeat of an insight of this turn or of a correction already kept this session']);

  // A different correction in the same session is still kept.
  const third = harness({ updates: [{ existing_name: 'Descaling interval', flash_summary: 'Descale every six weeks in soft water', body: 'Soft water leaves little limescale. Six weeks between descaling runs is enough.', reason: 'new' }] });
  third.deps.session = session;
  await handleSummarize(third.deps);
  assert.deepEqual(third.created().map(c => c.name), ['Descaling interval']);
});

test('an update that repeats an insight written in the same turn is not written twice', async () => {
  const h = harness({
    insights: [{ name: 'Cutout trips at 94', node_type: 'fact', flash_summary: CORRECTION.flash_summary, body: CORRECTION.body }],
    updates: [{ existing_name: 'Kettle cutout temperature', ...CORRECTION }]
  });
  await handleSummarize(h.deps);
  assert.deepEqual(h.created().map(c => c.name), ['Cutout trips at 94']);
  assert.equal(notApplied(h).length, 1);
  assert.match(notApplied(h)[0], /^1 not written, a repeat of /);
});

test('when a neuron already has the name given, the log says the update was not written, not that it was kept', async () => {
  // The name is live but was not listed (or the read for the supersession failed):
  // the update is not applied, and the insight loop finds the name taken.
  const h = harness({ live: ['Kettle cutout'], updates: [{ existing_name: 'Kettle cutout', ...CORRECTION }] });
  await handleSummarize(h.deps);
  assert.deepEqual(h.created(), []);
  assert.deepEqual(notApplied(h), ['1 not written, a neuron already has the name given']);
});
