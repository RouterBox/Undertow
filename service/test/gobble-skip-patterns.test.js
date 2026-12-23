// Gobble's configurable skip list (daemon-config.json → gobble.skipCommandPatterns):
// a tool event whose input contains a listed substring is dropped before the
// model is asked. The list ships empty. Stubs only: no Neo4j, no model call.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleIngest } from '../daemons/gobble.js';

// A narration command: an agent running an invented text-to-speech script.
const SPEAK_EVENT = {
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command: 'python tools/speak.py --voice example "the build is green"' },
  tool_response: 'ok'
};

// Runs one ingest and reports whether the model was asked and what was logged.
async function ingest(extra = {}) {
  const asked = [];
  const logged = [];
  await handleIngest({
    req_body: SPEAK_EVENT,
    runCypher: async () => [],
    callAnthropic: async (model, system, user) => { asked.push(user); return null; },
    embedNeuron: async () => {},
    getSession: () => ({ activeTopics: [], pendingFlashes: [], currentProject: null }),
    randomUUID: () => 'u',
    log: (...args) => { logged.push(args.join(' ')); },
    ...extra
  });
  return { asked, logged };
}

test('default (empty list): a text-to-speech command reaches the model', async () => {
  const byDefault = await ingest();
  assert.equal(byDefault.asked.length, 1, 'nothing is skipped by name out of the box');
  const emptyList = await ingest({ skipCommandPatterns: [] });
  assert.equal(emptyList.asked.length, 1);
});

test('a listed substring skips the event before the model is asked', async () => {
  const { asked, logged } = await ingest({ skipCommandPatterns: ['speak.py'] });
  assert.deepEqual(asked, []);
  assert.ok(logged.some(l => l.includes('filtered (skip pattern): Bash')), 'the skip is logged');
});

test('matching is a case-sensitive substring of the tool input', async () => {
  assert.equal((await ingest({ skipCommandPatterns: ['SPEAK.PY'] })).asked.length, 1, 'other case does not match');
  assert.equal((await ingest({ skipCommandPatterns: ['unrelated-tool', 'tools/speak'] })).asked.length, 0, 'any listed entry is enough');
});

test('a missing, malformed or blank list skips nothing', async () => {
  assert.equal((await ingest({ skipCommandPatterns: undefined })).asked.length, 1);
  assert.equal((await ingest({ skipCommandPatterns: 'speak.py' })).asked.length, 1, 'a string is not a list');
  assert.equal((await ingest({ skipCommandPatterns: ['', null] })).asked.length, 1, 'an empty entry matches nothing');
});

test('a new neuron frees its name from a held one before the write; a quarantined write does not', async () => {
  const run = async (writeNamespace) => {
    const calls = [];
    await ingest({
      runCypher: async (q, p) => { calls.push({ q, p }); return []; },
      callAnthropic: async (model) => ({ model, response: { content: [{ text: JSON.stringify({ action: 'create', neuron: { name: 'Bread proofs overnight', node_type: 'fact', flash_summary: 'Cold proof, 12 hours', body: 'In the fridge.' } }) }] } }),
      writeNamespace
    });
    return { frees: calls.findIndex(c => /SET n\.name = n\.name \+ ' \(held '/.test(c.q)), creates: calls.findIndex(c => /CREATE \(n:Neuron/.test(c.q)) };
  };
  const live = await run(null);
  assert.ok(live.frees >= 0 && live.creates > live.frees, JSON.stringify(live));
  const held = await run('quarantine');
  assert.equal(held.frees, -1);
  assert.ok(held.creates >= 0);
});
