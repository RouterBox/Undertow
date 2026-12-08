// Prowler never sends a prompt or topic that names a private term to the web.
// The list is prowler.privateTerms; a missing key is an empty list, and the
// earlier key name is still read. fetch and runCypher are stubbed.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import prowler from '../daemons/prowler.js';
import { loadConfig, getConfig } from '../daemons/loader.js';

await loadConfig();

const ANSWER = 'Event sourcing keeps an append-only log of changes and rebuilds state by replaying it. '.repeat(2);
const PLAIN = 'event sourcing architecture pattern';
const PRIVATE = 'bluebird rollout architecture pattern';
const PROMPT_TAIL = ' and how does it compare with the alternative approaches that other teams commonly recommend for this kind of work?';

let fetchCalls;
const saved = {};

beforeEach(() => {
  fetchCalls = [];
  saved.fetch = globalThis.fetch;
  saved.perplexity = process.env.PERPLEXITY_API_KEY;
  saved.brave = process.env.BRAVE_API_KEY;
  process.env.PERPLEXITY_API_KEY = 'test-key';
  process.env.BRAVE_API_KEY = 'test-key';
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: ANSWER } }],
        web: { results: [{ title: 't', description: 'd', url: 'https://example.com' }] },
      }),
    };
  };
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  for (const [k, env] of [['perplexity', 'PERPLEXITY_API_KEY'], ['brave', 'BRAVE_API_KEY']]) {
    if (saved[k] === undefined) delete process.env[env]; else process.env[env] = saved[k];
  }
});

function configure(settings) {
  getConfig().daemons.prowler = { enabled: true, ...settings };
}

const deep = (topics) => prowler.deepResearch({ topics, session: {}, runCypher: async () => [], embedNeuron: async () => {}, log: () => {} });
const brave = (prompt) => prowler.query({ prompt, keywords: prompt.toLowerCase().split(/\W+/), session: {}, config: {}, log: () => {} });

test('a topic that names a private term is not researched; others are', async () => {
  configure({ privateTerms: ['Bluebird'] });
  const r = await deep([PRIVATE, PLAIN]);
  assert.equal(r.neurons, 1);
  assert.equal(fetchCalls.length, 1);
});

test('a prompt that names a private term makes no web search', async () => {
  configure({ privateTerms: ['bluebird'] });
  assert.deepEqual(await brave('What is the Bluebird rollout strategy' + PROMPT_TAIL), []);
  assert.equal(fetchCalls.length, 0);

  const found = await brave('What is the canary rollout strategy' + PROMPT_TAIL);
  assert.equal(found.length, 1);
  assert.equal(fetchCalls.length, 1);
});

test('no list configured means no private terms', async () => {
  configure({});
  const r = await deep([PRIVATE, PLAIN]);
  assert.equal(r.neurons, 2);
});

test('a single string is a list of one term', async () => {
  configure({ privateTerms: 'Bluebird' });
  assert.equal((await deep([PRIVATE, PLAIN])).neurons, 1);
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(await brave('What is the Bluebird rollout strategy' + PROMPT_TAIL), []);
  assert.equal(fetchCalls.length, 1, 'no web search for the prompt either');
});

test('any other value that is not a list is ignored, with one warning', async () => {
  configure({ privateTerms: { bluebird: true } });
  const logs = [];
  const run = () => prowler.deepResearch({ topics: [PRIVATE], session: {}, runCypher: async () => [], embedNeuron: async () => {}, log: (source, level, msg) => logs.push({ level, msg }) });
  assert.equal((await run()).neurons, 1);
  await run();
  const warnings = logs.filter(l => l.level === 'warn');
  assert.equal(warnings.length, 1, 'once per process');
  assert.match(warnings[0].msg, /prowler\.privateTerms/);
  assert.match(warnings[0].msg, /IGNORED/);
});

test('the earlier key name is still read, alone or beside the new one', async () => {
  configure({ swarmLexicon: ['bluebird'] });
  assert.equal((await deep([PRIVATE])).neurons, 0);
  assert.equal(fetchCalls.length, 0);

  configure({ privateTerms: ['sourcing'], swarmLexicon: ['bluebird'] });
  assert.equal((await deep([PRIVATE, PLAIN])).neurons, 0, 'both lists apply');
  assert.equal(fetchCalls.length, 0);
});
