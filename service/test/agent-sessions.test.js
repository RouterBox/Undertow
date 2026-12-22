// Agent sessions: an agent roster (or a cwd pattern) says a session is an
// agent, and what Dreamer writes from it goes through the held tier unless agentInsights is on.
// Stubs only: no Neo4j, no Anthropic, no network (fetch is stubbed).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { lookupAgent, resetRosterCache } from '../agent-roster.js';
import { canRelease } from '../held.js';
import keeper from '../daemons/keeper.js';
import { handleSummarize, summarizeForTurn } from '../daemons/dreamer.js';

// --- the roster module ---

// A fetch stub: `routes` maps a URL to a JSON body, or to null for a roster that is down.
function fakeFetch(routes) {
  const hits = [];
  const fetchImpl = async (url) => {
    hits.push(url);
    if (routes[url] === null || routes[url] === undefined) throw new Error('connection refused');
    return { ok: true, json: async () => routes[url] };
  };
  return { fetchImpl, hits };
}

// The Keeper persists its ledger to disk, so ids are unique per run.
const RUN = Date.now().toString(36);
const SESS_A = `sess-a-${RUN}`;
const DREAMER_SID = `ag-dreamer-${RUN}`;

const ROSTER = {
  sessions: [
    { name: 'worker-a', session_id: SESS_A, kind: 'agent' },
    { name: 'by-hand', session_id: 'sess-manual', kind: 'manual' },
    { name: 'no-id', kind: 'agent' },
    { name: 'no-id-no-kind' },
  ],
};

test('roster: a listed session is an agent, with the entry name as label', async () => {
  resetRosterCache();
  const { fetchImpl } = fakeFetch({ 'http://r1/': ROSTER });
  assert.deepEqual(await lookupAgent(SESS_A, { urls: ['http://r1/'], fetchImpl }), { status: 'agent', label: 'worker-a' });
});

test('roster: an id no roster lists is not-listed when every roster answered', async () => {
  resetRosterCache();
  const { fetchImpl } = fakeFetch({ 'http://r1/': ROSTER });
  assert.deepEqual(await lookupAgent('someone-else', { urls: ['http://r1/'], fetchImpl }), { status: 'not-listed' });
});

test('roster: no roster configured, or a roster that did not answer, is unknown', async () => {
  resetRosterCache();
  assert.deepEqual(await lookupAgent(SESS_A, { urls: [] }), { status: 'unknown' });
  const { fetchImpl } = fakeFetch({ 'http://r1/': ROSTER, 'http://down/': null });
  assert.deepEqual(await lookupAgent('someone-else', { urls: ['http://r1/', 'http://down/'], fetchImpl }), { status: 'unknown' });
  // ...but a hit on the roster that did answer still counts.
  assert.equal((await lookupAgent(SESS_A, { urls: ['http://r1/', 'http://down/'], fetchImpl })).status, 'agent');
  resetRosterCache();
  const bad = async () => ({ ok: true, json: async () => ({ unexpected: 'shape' }) });
  assert.deepEqual(await lookupAgent(SESS_A, { urls: ['http://r1/'], fetchImpl: bad }), { status: 'unknown' });
  resetRosterCache();
  const http500 = async () => ({ ok: false, json: async () => ROSTER });
  assert.deepEqual(await lookupAgent(SESS_A, { urls: ['http://r1/'], fetchImpl: http500 }), { status: 'unknown' });
});

test('roster: every entry is an agent session unless kinds are configured; then an entry with another kind is ignored', async () => {
  resetRosterCache();
  const { fetchImpl } = fakeFetch({ 'http://r1/': ROSTER, 'http://bare/': [{ session_id: 'sess-bare' }] });
  // No kinds configured (the default): kind is not looked at.
  assert.equal((await lookupAgent('sess-manual', { urls: ['http://r1/'], fetchImpl })).status, 'agent');
  // Kinds configured: only those kinds count, and an entry with no kind always counts.
  resetRosterCache();
  assert.equal((await lookupAgent('sess-manual', { urls: ['http://r1/'], kinds: ['agent'], fetchImpl })).status, 'not-listed');
  assert.equal((await lookupAgent(SESS_A, { urls: ['http://r1/'], kinds: ['agent'], fetchImpl })).status, 'agent');
  resetRosterCache();
  assert.equal((await lookupAgent('sess-manual', { urls: ['http://r1/'], kinds: ['agent', 'manual'], fetchImpl })).status, 'agent');
  // The response may be a bare array; an entry with no name is labelled 'roster'.
  resetRosterCache();
  assert.deepEqual(await lookupAgent('sess-bare', { urls: ['http://bare/'], kinds: ['agent'], fetchImpl }), { status: 'agent', label: 'roster' });
});

test('roster: the older response shape (list under `contexts`, id as `sessionId`) is still read', async () => {
  resetRosterCache();
  const { fetchImpl } = fakeFetch({ 'http://old/': { contexts: [{ sessionId: 'sess-old', name: 'o' }] }, 'http://mixed/': { sessions: [{ sessionId: 'sess-mixed' }] } });
  assert.deepEqual(await lookupAgent('sess-old', { urls: ['http://old/'], fetchImpl }), { status: 'agent', label: 'o' });
  resetRosterCache();
  assert.deepEqual(await lookupAgent('sess-mixed', { urls: ['http://mixed/'], fetchImpl }), { status: 'agent', label: 'roster' });
});

test('roster config: a value that was set but holds no usable URL is not "no roster": one startup warning, shown in the snapshot, and nothing is released until it is fixed', async () => {
  const cases = [
    ['a mistyped scheme', ['htp://r1/list']],
    ['a single string', 'http://r1/'],
    ['a list with one empty string', ['']],
    ['a list of non-URLs', ['not a url', 'ftp://host/x', 42, null]],
    ['an object', { url: 'http://r1/' }],
  ];
  for (const [what, value] of cases) {
    resetRosterCache();
    const logs = [];
    keeper.init({ daemonConfig: { agentRosters: value }, log: (endpoint, level, message) => logs.push({ level, message }) });
    const warns = logs.filter(l => l.level === 'warn');
    assert.equal(warns.length, 1, `${what}: one warning`);
    assert.match(warns[0].message, /keeper\.agentRosters is malformed/, what);
    assert.match(warns[0].message, /no agent roster can be asked, so no held neuron is released/, what);
    assert.doesNotMatch(warns[0].message, /r1|ftp/, 'the value is not echoed');
    assert.deepEqual(keeper.snapshot().config.agentRosters, [], what);
    assert.equal(keeper.snapshot().agentRoster, 'invalid', what);
    // Nothing can be asked. What the session writes follows agentRosterUnreachable
    // (default: written as usual), but nothing confirms it as a person's:
    // no release, no declaration of human.
    const down = fakeFetch({});
    const sid = `ag-malformed-${RUN}-${cases.findIndex(c => c[0] === what)}`;
    keeper.recordPrompt(sid, '/work/app', 'conscious', `a prompt ${sid}`);
    keeper.noteHook(sid, 'UserPromptSubmit');
    assert.equal(await keeper.askRoster(sid, down.fetchImpl, { strict: true }), 'invalid', what);
    assert.deepEqual(await keeper.ingestDecision(sid, '/work/app', down.fetchImpl), { write: true, why: 'not an agent session' }, what);
    const release = await canRelease(keeper, sid, { fetchImpl: down.fetchImpl });
    assert.equal(release.ok, false, `${what}: release refused`);
    assert.match(release.reason, /keeper\.agentRosters is set but holds no usable URL/, what);
    const declared = await keeper.declareHuman(sid, down.fetchImpl, '/work/app');
    assert.equal(declared.ok, false, `${what}: not declared human`);
    assert.match(declared.reason, /fix the setting/, what);
    assert.equal(down.hits.length, 0, `${what}: no request is made`);
  }
  // With 'hold' the same setting holds what such a session offers.
  keeper.init({ daemonConfig: { agentRosters: ['htp://r1/list'], agentRosterUnreachable: 'hold' } });
  assert.equal(await keeper.askRoster(`ag-malformed-hold-${RUN}`), 'unknown');
  // Absent or empty is "feature off": nothing asked, release and declaration work.
  for (const value of [undefined, null, []]) {
    keeper.init({ daemonConfig: { agentRosters: value } });
    assert.equal(keeper.snapshot().agentRoster, 'off');
    const sid = `ag-noroster-${RUN}-${String(value)}`;
    keeper.recordPrompt(sid, '/work/app', 'conscious', `a prompt ${sid}`);
    keeper.noteHook(sid, 'UserPromptSubmit');
    assert.equal(await keeper.askRoster(sid, undefined, { strict: true }), 'none');
    assert.deepEqual(await canRelease(keeper, sid), { ok: true, reason: null });
  }
  // A list with some valid entries keeps those, and says so.
  const logs = [];
  keeper.init({ daemonConfig: { agentRosters: ['http://r1/', '', ' https://r2/list '] }, log: (endpoint, level, message) => logs.push({ level, message }) });
  assert.deepEqual(keeper.snapshot().config.agentRosters, ['http://r1/', 'https://r2/list']);
  assert.match(logs.find(l => l.level === 'warn').message, /only its 2 valid URL\(s\) are asked/);
  assert.equal(keeper.snapshot().agentRoster, 'configured');
  // A well-formed value warns about nothing.
  const quiet = [];
  keeper.init({ daemonConfig: { agentRosters: ['http://r1/'] }, log: (endpoint, level, message) => quiet.push({ level, message }) });
  assert.equal(quiet.filter(l => l.level === 'warn').length, 0);
  keeper.init({ daemonConfig: {} });
});

test("sessions taken for a person's while a roster did not answer are listed in the snapshot, newest 100", async () => {
  const listed = () => keeper.snapshot().rosterUnansweredSessions;
  const before = listed().length;
  const down = fakeFetch({ 'http://r1/': null });
  const up = fakeFetch({ 'http://r1/': ROSTER });
  // The roster answers: nothing is listed.
  resetRosterCache();
  keeper.init({ daemonConfig: { agentRosters: ['http://r1/'] } });
  await keeper.ingestDecision(`ag-answered-${RUN}`, '/work/app', up.fetchImpl);
  assert.equal(listed().length, before);
  // It does not answer, default 'live': the session writes and is listed, once, with a count.
  resetRosterCache();
  const sid = `ag-unanswered-${RUN}`;
  assert.equal((await keeper.ingestDecision(sid, '/work/app', down.fetchImpl)).write, true);
  assert.equal((await keeper.ingestDecision(sid, '/work/app', down.fetchImpl)).write, true);
  const mine = listed().filter(s => s.session_id === sid);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].count, 2);
  assert.ok(mine[0].first <= mine[0].last);
  // A release attempt (strict) writes nothing live and is not listed; nor is anything under 'hold'.
  await keeper.askRoster(`ag-strict-${RUN}`, down.fetchImpl, { strict: true });
  keeper.init({ daemonConfig: { agentRosters: ['http://r1/'], agentRosterUnreachable: 'hold' } });
  assert.equal((await keeper.ingestDecision(`ag-held-${RUN}`, '/work/app', down.fetchImpl)).write, false);
  assert.deepEqual(listed().filter(s => s.session_id !== sid).length, before);
  // Bounded: the oldest entries go first.
  keeper.init({ daemonConfig: { agentRosters: ['http://r1/'] } });
  for (let i = 0; i < 105; i++) await keeper.askRoster(`ag-many-${RUN}-${i}`, down.fetchImpl);
  assert.equal(listed().length, 100);
  assert.equal(listed().some(s => s.session_id === sid), false, 'the oldest was dropped');
  assert.equal(listed().at(-1).session_id, `ag-many-${RUN}-104`);
  resetRosterCache();
  keeper.init({ daemonConfig: {} });
});

test('keeper config: other list-valued keys that are not lists are ignored, not treated as rules that match everything', () => {
  const logs = [];
  keeper.init({ daemonConfig: { agentCwdPatterns: 'agents', agentRosterKinds: 'agent', agentRosterUnreachable: 'maybe' }, log: (endpoint, level, message) => logs.push({ level, message }) });
  // A string used to be walked character by character, so any cwd containing an 'a' was an agent's.
  assert.equal(keeper.isAgentSession(`ag-strpattern-${RUN}`, 'C:/work/a-plain-app').agent, false);
  const c = keeper.snapshot().config;
  assert.deepEqual([c.agentCwdPatterns, c.agentRosterKinds, c.agentRosterUnreachable], [[], [], 'live']);
  assert.equal(logs.filter(l => l.level === 'warn').length, 3);
  keeper.init({ daemonConfig: {} });
});

test('nothing configured: every session is a person\'s, everything writes live, and no request leaves the service', async () => {
  resetRosterCache();
  keeper.init({ daemonConfig: {} });
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (...a) => { requests.push(a); throw new Error('no request expected'); };
  try {
    const sid = `ag-default-${RUN}`;
    keeper.recordPrompt(sid, 'C:/work/app', 'conscious', 'a prompt');
    keeper.noteHook(sid, 'UserPromptSubmit');
    assert.equal(await keeper.askRoster(sid), 'none');
    assert.deepEqual(keeper.sessionKind(sid, 'C:/work/app'), { kind: 'human', why: 'default' });
    assert.deepEqual(await keeper.resolveAgent(sid, 'C:/work/app'), { agent: false, why: 'not flagged' });
    assert.deepEqual(await keeper.ingestDecision(sid, 'C:/work/app'), { write: true, why: 'not an agent session' });
    assert.deepEqual(await keeper.declareHuman(sid, undefined, 'C:/work/app'), { ok: true, reason: null });
    // Stop: the ordinary prompt, and what it writes goes to the live graph.
    const created = [];
    const prompts = [];
    await summarizeForTurn({
      req_body: { session_id: sid, cwd: 'C:/work/app', stop_reason: 'end_turn' },
      session: { activeTopics: [], pendingFlashes: [], currentProject: null },
      runCypher: async (q, p) => { if (/CREATE \(n:Neuron/.test(q)) created.push(p); return []; },
      callAnthropic: async (model, system) => { prompts.push(system); return { response: { content: [{ text: JSON.stringify({ insights: [{ name: 'Oven runs hot', node_type: 'fact', flash_summary: 'The oven runs 10 degrees hot', body: 'Measured twice with a probe. Set it lower.' }], updates: [], flash_outcomes: [], train_of_thought: [] }) }] } }; },
      embedNeuron: async () => {}, randomUUID: () => 'u-1',
      isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
      wonder: {}, spider: {}, janitor: {}, prowler: {}, log: () => {}
    }, keeper);
    assert.equal(prompts.length, 1);
    assert.ok(created.length >= 1, 'the insight was written');
    assert.ok(created.every(p => p.ns === null), 'to the live graph, not the held tier');
    assert.equal(requests.length, 0, 'no outbound request');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('roster: the answer is cached for 60 seconds', async () => {
  resetRosterCache();
  const { fetchImpl, hits } = fakeFetch({ 'http://r1/': ROSTER });
  let t = 1_000_000;
  const now = () => t;
  await lookupAgent(SESS_A, { urls: ['http://r1/'], fetchImpl, now });
  await lookupAgent('someone-else', { urls: ['http://r1/'], fetchImpl, now });
  t += 59_000;
  await lookupAgent(SESS_A, { urls: ['http://r1/'], fetchImpl, now });
  assert.equal(hits.length, 1);
  t += 2_000;
  await lookupAgent(SESS_A, { urls: ['http://r1/'], fetchImpl, now });
  assert.equal(hits.length, 2);
});

// --- the Keeper ---

const initKeeper = (cfg) => keeper.init({ daemonConfig: cfg });

test('keeper: a roster hit flags the session and the flag outlives a roster outage', async () => {
  resetRosterCache();
  initKeeper({ agentRosters: ['http://r1/'] });
  const up = fakeFetch({ 'http://r1/': ROSTER });
  assert.equal(keeper.isAgentSession(SESS_A, 'C:/x').agent, false, 'not an agent before anyone asked the roster');
  const a = await keeper.resolveAgent(SESS_A, 'C:/x', up.fetchImpl);
  assert.deepEqual(a, { agent: true, why: 'flagged (worker-a)' });
  assert.equal(keeper.snapshot().agentSessions[SESS_A], 'worker-a');
  resetRosterCache();
  const down = fakeFetch({ 'http://r1/': null });
  assert.equal((await keeper.resolveAgent(SESS_A, 'C:/x', down.fetchImpl)).agent, true);
  assert.equal(down.hits.length, 0, 'a flagged session does not ask the roster again');
  // A session the roster does not list, and one asked about while the roster is down, are not agents.
  resetRosterCache();
  assert.equal((await keeper.resolveAgent(`ag-person-${RUN}`, 'C:/x', up.fetchImpl)).agent, false);
  resetRosterCache();
  assert.equal((await keeper.resolveAgent(`ag-outage-${RUN}`, 'C:/x', down.fetchImpl)).agent, false);
});

test('keeper: a cwd pattern marks an agent that is on no roster; neither means not an agent', async () => {
  resetRosterCache();
  initKeeper({ agentCwdPatterns: ['Agent-Home'] });
  assert.deepEqual(keeper.isAgentSession(`ag-cwd-${RUN}`, 'C:/work/agent-home/repo'), { agent: true, why: 'cwd matches "Agent-Home"' });
  assert.deepEqual(keeper.isAgentSession(`ag-plain-${RUN}`, 'C:/work/other'), { agent: false, why: 'not flagged' });
  assert.deepEqual(await keeper.resolveAgent(`ag-plain-${RUN}`, 'C:/work/other'), { agent: false, why: 'not flagged' });
  // Behaviour is never the test: heavy tool use and a promotion do not make an agent.
  keeper.recordPrompt(`ag-busy-${RUN}`, 'C:/work/other', 'conscious', `one long task ${RUN}`);
  for (let i = 0; i < 200; i++) keeper.recordToolEvent(`ag-busy-${RUN}`);
  assert.equal(keeper.isAgentSession(`ag-busy-${RUN}`, 'C:/work/other').agent, false);
});

test('keeper: folder patterns match whichever way the path separators are written, with or without a trailing one', () => {
  const cwds = ['C:\\work\\agent-runs\\bot1', 'C:/work/agent-runs/bot1', '/work/agent-runs/bot1/', 'C:\\work\\Agent-Runs\\bot1\\repo'];
  for (const pattern of ['agent-runs/bot1', 'agent-runs\\bot1', 'agent-runs/bot1/', 'agent-runs\\bot1\\']) {
    initKeeper({ agentCwdPatterns: [pattern], cwdRules: [{ pattern, tier: 'off' }] });
    cwds.forEach((cwd, i) => {
      assert.equal(keeper.isAgentSession(`ag-sep-${RUN}-${pattern.length}-${i}`, cwd).agent, true, `${pattern} matches ${cwd}`);
      assert.equal(keeper.cwdIsOff(cwd), true, `cwd rule ${pattern} matches ${cwd}`);
    });
    assert.equal(keeper.isAgentSession(`ag-sep-no-${RUN}`, 'C:\\work\\agent-runs\\bot2').agent, false);
    assert.equal(keeper.cwdIsOff('C:/work/other'), false);
  }
  initKeeper({});
});

// --- Dreamer ---

const INSIGHT = { name: 'Gate design', node_type: 'insight', flash_summary: 'One run at a time', body: 'Two sentences of body. Enough to pass.' };
const UPDATE = { existing_name: 'Old fact', flash_summary: 'new', body: 'New body text here.', reason: 'changed' };

function dreamerHarness(extra = {}) {
  const calls = [];
  const logs = [];
  const entry = { turn: Date.now(), flashes: ['Kettle: flash'], sourceNeurons: ['Kettle'], neuronDomains: { Kettle: true }, neuronDaemons: { Kettle: 'vector' }, flashNeurons: ['Kettle'] };
  const deps = {
    req_body: { session_id: DREAMER_SID, cwd: 'C:/work/other' },
    session: { activeTopics: [], pendingFlashes: [entry], explicitFeedback: {} },
    runCypher: async (q, p) => { calls.push({ q, p }); return []; },
    callAnthropic: async () => ({
      model: 'claude-sonnet-5-5',
      response: { content: [{ text: JSON.stringify({
        insights: [INSIGHT], updates: [UPDATE],
        train_of_thought: ['Topic one', 'Topic two'],
        flash_results: [{ flash_text: 'Kettle: flash', status: 'pursued' }]
      }) }] }
    }),
    embedNeuron: async () => {}, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (...a) => logs.push(a),
    ...extra
  };
  const wrote = (name) => calls.some(c => /CREATE \(n:Neuron/.test(c.q) && c.p?.name === name);
  const superseded = () => calls.some(c => c.p?.name === 'Old fact');
  const pursued = () => calls.some(c => /times_pursued = n\.times_pursued \+ 1/.test(c.q));
  return { deps, calls, logs, wrote, superseded, pursued };
}

const HELD_QUERY = (c) => /CREATE \(n:Neuron/.test(c.q) && c.p?.ns === 'quarantine';

test('dreamer: from an agent session an insight with no durable kind is not written, a durable one is held, no update is applied; judging and train of thought still run', async () => {
  const h = dreamerHarness();
  await handleSummarize({ ...h.deps, agentSession: true });
  assert.equal(h.wrote('Gate design'), false, 'no durable kind: not written');
  assert.equal(h.superseded(), false, 'no query touches the neuron an update named');
  assert.equal(h.pursued(), true, 'the flash result is still applied');
  assert.equal(h.wrote('Topic one') || h.wrote('Topic two'), false, 'a topic is not written as a neuron');
  assert.ok(h.calls.some(c => c.p?.src === 'Topic one' && c.p?.tgt === 'Topic two'), 'train of thought still runs');

  const d = dreamerHarness();
  d.deps.callAnthropic = async () => ({ model: 'claude-sonnet-5-5', response: { content: [{ text: JSON.stringify({ insights: [{ ...INSIGHT, kind: 'lesson' }], train_of_thought: [], flash_results: [] }) }] } });
  await handleSummarize({ ...d.deps, agentSession: true });
  const created = d.calls.filter(c => /CREATE \(n:Neuron/.test(c.q) && c.p?.name === 'Gate design');
  assert.equal(created.length, 1);
  assert.equal(HELD_QUERY(created[0]), true, 'a durable insight lands in the held namespace');
  assert.equal(created[0].p.originKind, 'agent');
});

test("dreamer: from a person's session the same turn writes the insight live and applies the update", async () => {
  const h = dreamerHarness();
  await handleSummarize(h.deps);
  assert.equal(h.wrote('Gate design'), true);
  assert.equal(h.superseded(), true);
  assert.equal(h.pursued(), true);
});

test("stop: an agent session goes through the held tier by default, and is summarized like a person's when agentInsights is on", async () => {
  resetRosterCache();
  initKeeper({});
  keeper.recordPrompt(DREAMER_SID, 'C:/work/other', 'conscious', `do the long task please ${RUN}`);
  keeper.markAgent(DREAMER_SID, 'worker-a');

  const off = dreamerHarness();
  await summarizeForTurn(off.deps, keeper);
  assert.equal(off.wrote('Gate design'), false);
  assert.equal(off.superseded(), false);
  assert.equal(off.pursued(), true);
  assert.equal(off.calls.some(HELD_QUERY), false, 'the offered insight has no durable kind, so nothing is held either');

  initKeeper({ agentInsights: true });
  const on = dreamerHarness();
  await summarizeForTurn(on.deps, keeper);
  assert.equal(on.wrote('Gate design'), true, 'agentInsights true restores the live write');
  assert.equal(on.calls.some(HELD_QUERY), false);
  assert.equal(on.superseded(), true);

  // A session that is not an agent is untouched by the default.
  initKeeper({});
  keeper.recordPrompt(`ag-person2-${RUN}`, 'C:/work/other', 'conscious', `a person asking something ${RUN}`);
  const person = dreamerHarness({ req_body: { session_id: `ag-person2-${RUN}`, cwd: 'C:/work/other' } });
  await summarizeForTurn(person.deps, keeper);
  assert.equal(person.wrote('Gate design'), true);
});
