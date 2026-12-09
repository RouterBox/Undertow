// A flash entry is judged only against the turn it was injected in. An entry
// still open from an earlier turn (interrupted, or its model call failed) used
// to be sent to the judge as "injected this turn" and judged against a reply
// that never saw it. It is now closed with no verdict.
// Stubbed runCypher / callAnthropic and a temp transcript; no Neo4j or network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleSummarize } from '../daemons/dreamer.js';

const MIN = 60 * 1000;

function transcriptFile(promptAt) {
  const dir = mkdtempSync(join(tmpdir(), 'undertow-own-turn-'));
  const path = join(dir, 't.jsonl');
  const prompt = { type: 'user', turnOrigin: 'human', message: { role: 'user', content: 'How long should the kettle rest?' } };
  if (promptAt !== undefined) prompt.timestamp = new Date(promptAt).toISOString();
  writeFileSync(path, [
    JSON.stringify(prompt),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Two minutes off the boil.' }] } })
  ].join('\n'));
  return path;
}

const entryFor = (name, flash, turn) => ({
  turn, flashes: [flash], flashNeurons: [name], sourceNeurons: [name],
  neuronDomains: { [name]: true }, neuronDaemons: { [name]: 'vector' }
});

// The stub judge dismisses every flash it is shown.
function harness({ transcript, entries }) {
  const writes = [];
  const logs = [];
  const prompts = [];
  const deps = {
    req_body: { session_id: 's1', transcript_path: transcript },
    session: { activeTopics: [], pendingFlashes: entries },
    runCypher: async (q, p) => {
      if (/times_(pursued|dismissed) = n\.times_\1 \+ 1/.test(q)) writes.push(p.name);
      return [];
    },
    callAnthropic: async (model, system, prompt) => {
      prompts.push(prompt);
      const shown = entries.flatMap(e => e.flashes).filter(f => prompt.includes(f));
      return { model: 'claude-sonnet-5-5', response: { content: [{ text: JSON.stringify({
        insights: [], updates: [], train_of_thought: [], flash_results: shown.map(f => ({ flash_text: f, status: 'dismissed' }))
      }) }] } };
    },
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message) => logs.push(message)
  };
  return { deps, writes, logs, prompts };
}

test('an entry left over from an earlier turn is not sent to the judge and gets no verdict', async () => {
  const now = Date.now();
  const promptAt = now - MIN;
  const leftOver = entryFor('Descaling', 'descaling flash from the interrupted turn', promptAt - 2 * MIN);
  const own = entryFor('Kettle rest', 'kettle rest flash from this turn', promptAt + 1500);
  const h = harness({ transcript: transcriptFile(promptAt), entries: [leftOver, own] });
  await handleSummarize(h.deps);

  assert.equal(h.prompts.length, 1);
  assert.ok(h.prompts[0].includes(own.flashes[0]));
  assert.ok(!h.prompts[0].includes(leftOver.flashes[0]), 'the left-over flash is not listed as injected this turn');
  assert.deepEqual(h.writes, ['Kettle rest'], 'only this turn\'s neuron gets an outcome');
  assert.equal(own.judged, true);
  assert.equal(leftOver.judged, true, 'closed, so no later Stop judges it either');
  assert.ok(h.logs.includes('1 flash entry left over from an earlier turn: closed with no verdict'));
});

test('an entry injected just before the prompt line was written belongs to the turn', async () => {
  const promptAt = Date.now() - MIN;
  const own = entryFor('Kettle rest', 'kettle rest flash from this turn', promptAt - 800);
  const h = harness({ transcript: transcriptFile(promptAt), entries: [own] });
  await handleSummarize(h.deps);
  assert.deepEqual(h.writes, ['Kettle rest']);
});

test('an entry of a turn that ran longer than 10 minutes is still judged at its Stop', async () => {
  const promptAt = Date.now() - 25 * MIN;
  const own = entryFor('Kettle rest', 'kettle rest flash from this turn', promptAt + 2000);
  const h = harness({ transcript: transcriptFile(promptAt), entries: [own] });
  await handleSummarize(h.deps);
  assert.deepEqual(h.writes, ['Kettle rest']);
});

test('a transcript with no prompt time: every open entry of the last 10 minutes is judged, as before', async () => {
  const now = Date.now();
  const recent = entryFor('Descaling', 'descaling flash', now - 3 * MIN);
  const own = entryFor('Kettle rest', 'kettle rest flash', now - MIN);
  const old = entryFor('Limescale', 'limescale flash', now - 11 * MIN);
  const h = harness({ transcript: transcriptFile(undefined), entries: [old, recent, own] });
  await handleSummarize(h.deps);
  assert.deepEqual(h.writes.sort(), ['Descaling', 'Kettle rest']);
  assert.equal(old.judged, undefined, 'outside the window: left as it was');
});

// Some user lines land in the middle of a turn. They must not move the start of
// the turn past the turn's own flash entry.
// midLine is one user line, or several written one after the other.
function transcriptWithMidTurnLine(promptAt, midLine) {
  const dir = mkdtempSync(join(tmpdir(), 'undertow-mid-turn-'));
  const path = join(dir, 't.jsonl');
  const iso = (ms) => new Date(ms).toISOString();
  const mid = (Array.isArray(midLine) ? midLine : [midLine]).map((l, i) => ({ type: 'user', timestamp: iso(promptAt + MIN + i * 1000), ...l }));
  writeFileSync(path, [
    { type: 'user', turnOrigin: 'human', timestamp: iso(promptAt), message: { role: 'user', content: 'How long should the kettle rest?' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Checking the notes.' }] } },
    ...mid,
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Two minutes off the boil.' }] } }
  ].map(l => JSON.stringify(l)).join('\n'));
  return path;
}

const MID_TURN_LINES = {
  'a task notification': { turnOrigin: 'task_notification', message: { role: 'user', content: '<task-notification>background job done</task-notification>' } },
  'local command output': { message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' } },
  // A command that runs in the client: its line carries no turnOrigin, and its
  // output follows it (after a meta caveat line). Neither is sent to the model.
  'a local command': [
    { isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat: generated by local commands.</local-command-caveat>' } },
    { message: { role: 'user', content: '<command-name>/mcp</command-name>\n            <command-message>mcp</command-message>\n            <command-args></command-args>' } },
    { message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' } }
  ],
  'a local command with error output': [
    { message: { role: 'user', content: '<command-name>/model</command-name>\n<command-args>nope</command-args>' } },
    { message: { role: 'user', content: '<local-command-stderr>unknown model</local-command-stderr>' } }
  ],
  'an interrupt mark': { message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }
};

for (const [what, midLine] of Object.entries(MID_TURN_LINES)) {
  test(`${what} in the middle of a turn does not make the turn's own entry a left-over one`, async () => {
    const promptAt = Date.now() - 3 * MIN;
    const leftOver = entryFor('Descaling', 'descaling flash from an earlier turn', promptAt - 2 * MIN);
    const own = entryFor('Kettle rest', 'kettle rest flash from this turn', promptAt + 1500);
    const h = harness({ transcript: transcriptWithMidTurnLine(promptAt, midLine), entries: [leftOver, own] });
    await handleSummarize(h.deps);
    assert.deepEqual(h.writes, ['Kettle rest'], 'the entry injected with the prompt is judged');
    assert.equal(own.judged, true);
    assert.equal(leftOver.judged, true, 'an entry from before the prompt is still closed with no verdict');
  });
}

test('after a mid-turn line the 10-minute limit applies again: an older entry is left open, not judged and not closed', async () => {
  const promptAt = Date.now() - 30 * MIN;
  const old = entryFor('Kettle rest', 'kettle rest flash', promptAt + 1500);
  const h = harness({ transcript: transcriptWithMidTurnLine(promptAt, MID_TURN_LINES['a task notification']), entries: [old] });
  await handleSummarize(h.deps);
  assert.deepEqual(h.writes, []);
  assert.equal(old.judged, undefined);
});

test('a slash command that is a prompt (it carries turnOrigin human) is a certain turn start', async () => {
  const promptAt = Date.now() - 3 * MIN;
  const before = entryFor('Descaling', 'descaling flash', promptAt + 1500);
  const own = entryFor('Kettle rest', 'kettle rest flash from this turn', promptAt + MIN + 1500);
  const h = harness({
    transcript: transcriptWithMidTurnLine(promptAt, { turnOrigin: 'human', message: { role: 'user', content: '<command-name>/kettle-notes</command-name>\n<command-args>rest time</command-args>' } }),
    entries: [before, own]
  });
  await handleSummarize(h.deps);
  assert.deepEqual(h.writes, ['Kettle rest']);
  assert.equal(before.judged, true, 'from before the command: left over, closed with no verdict');
});

// A transcript that records no turnOrigin at all: a custom slash command line
// opens with <command-name> like a local command, but the model answers it.
for (const [what, lines] of Object.entries({
  'answered at once': [{ message: { role: 'user', content: '<command-name>/kettle-notes</command-name>\n<command-args>rest time</command-args>' } }],
  'with its expanded prompt as a meta line': [
    { message: { role: 'user', content: '<command-name>/kettle-notes</command-name>\n<command-args>rest time</command-args>' } },
    { isMeta: true, message: { role: 'user', content: 'Look up the kettle notes for: rest time' } }
  ]
})) {
  test(`with no turnOrigin, a slash command the model answers (${what}) is a certain turn start`, async () => {
    const promptAt = Date.now() - 3 * MIN;
    const before = entryFor('Descaling', 'descaling flash', promptAt + 1500);
    const own = entryFor('Kettle rest', 'kettle rest flash from this turn', promptAt + MIN + 1500);
    const h = harness({ transcript: transcriptWithMidTurnLine(promptAt, lines), entries: [before, own] });
    await handleSummarize(h.deps);
    assert.deepEqual(h.writes, ['Kettle rest'], 'the previous turn\'s entry is not judged against this reply');
    assert.equal(before.judged, true, 'from before the command: left over, closed with no verdict');
  });
}

test('with no turnOrigin, a command line at the very end of the transcript is a turn start (no output says otherwise)', async () => {
  const promptAt = Date.now() - 3 * MIN;
  const before = entryFor('Descaling', 'descaling flash', promptAt + 1500);
  const dir = mkdtempSync(join(tmpdir(), 'undertow-cmd-end-'));
  const path = join(dir, 't.jsonl');
  writeFileSync(path, [
    { type: 'user', turnOrigin: 'human', timestamp: new Date(promptAt).toISOString(), message: { role: 'user', content: 'How long should the kettle rest?' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Checking the notes.' }] } },
    { type: 'user', timestamp: new Date(promptAt + MIN).toISOString(), message: { role: 'user', content: '<command-name>/kettle-notes</command-name>' } }
  ].map(l => JSON.stringify(l)).join('\n'));
  const h = harness({ transcript: path, entries: [before] });
  await handleSummarize(h.deps);
  assert.deepEqual(h.writes, []);
  assert.equal(before.judged, true);
});

test('a scheduled prompt is a certain turn start: an entry from before it is left over', async () => {
  const promptAt = Date.now() - 3 * MIN;
  const before = entryFor('Descaling', 'descaling flash', promptAt + 1500);
  const h = harness({
    transcript: transcriptWithMidTurnLine(promptAt, { isMeta: true, turnOrigin: 'scheduled', message: { role: 'user', content: 'Scheduled check.' } }),
    entries: [before]
  });
  await handleSummarize(h.deps);
  assert.deepEqual(h.writes, []);
  assert.equal(before.judged, true);
});
