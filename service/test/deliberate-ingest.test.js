// Deliberate and involuntary writes on POST /undertow/ingest.
// A tool call (via 'mcp', or a caller_cwd) is a write an agent chose to make:
// accepted from any session that names itself, and handled live. The
// PostToolUse hook is involuntary and stays gated exactly as before.
// Stubs only: no Neo4j, no model, no network (fetch is stubbed).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resetRosterCache } from '../agent-roster.js';
import keeper, { ingestIntent, toolCall, offGuard } from '../daemons/keeper.js';
import { createIngestRoute } from '../ingest-route.js';
import { handleIngest as realHandleIngest } from '../daemons/gobble.js';

// The Keeper persists its ledger to disk, so ids are unique per run.
const RUN = Date.now().toString(36);
const id = (name) => `${name}-${RUN}`;
const ROSTER_URL = 'http://roster.invalid/';
const KEEPER_CALLS = ['recordToolEvent', 'noteHook', 'tierOf', 'turnHabituation', 'ingestDecision', 'countFastPath', 'askRoster', 'markAgent', 'register', 'recordPrompt'];

function initKeeper(cfg = {}) {
  resetRosterCache();
  keeper.init({ daemonConfig: cfg, log: () => {} });
}

// Send one request through the route. Reports the answer, what reached Gobble,
// the log lines, and which Keeper methods the route called.
async function send(body, { enabled = true, query = {}, knownProject = null, handleIngest, rosterDown = false } = {}) {
  const out = { answers: [], handled: [], logs: [], keeperCalls: [], sessionsMade: [] };
  const realGetSession = (sid) => { out.sessionsMade.push(sid); return { currentProject: knownProject }; };
  const route = createIngestRoute({
    handleIngest: handleIngest || (async (args) => { out.handled.push(args); }),
    isEnabled: () => enabled,
    sessionProject: () => knownProject,
    runCypher: async () => [],
    callAnthropic: async () => null,
    embedNeuron: async () => {},
    getSession: realGetSession,
    randomUUID: () => 'uid-1',
    log: (endpoint, level, message, data) => out.logs.push({ endpoint, level, message, data }),
    getDaemonConfig: () => ({ skipCommandPatterns: ['say-aloud'] }),
  });
  out.realGetSession = realGetSession;
  const originals = {};
  for (const name of KEEPER_CALLS) {
    originals[name] = keeper[name];
    keeper[name] = (...a) => { out.keeperCalls.push(name); return originals[name].apply(keeper, a); };
  }
  const realFetch = globalThis.fetch;
  if (rosterDown) globalThis.fetch = async () => { throw new Error('connection refused'); };
  try {
    await route({ body, query }, { json: (payload) => { out.answers.push(payload); } });
  } finally {
    Object.assign(keeper, originals);
    globalThis.fetch = realFetch;
  }
  return out;
}

const hookBody = (sid, extra = {}) => ({ session_id: sid, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'notes.txt' }, tool_response: 'ok', cwd: '/work/app', ...extra });
const toolBody = (sid, extra = {}) => ({ session_id: sid, tool_name: 'note', tool_input: { topic: 'apples' }, tool_response: 'A fact about apples worth keeping.', via: 'mcp', ...extra });

// --- the decision (pure) ---

test('toolCall: via mcp or a non-empty caller_cwd, in body or query; nothing else', () => {
  assert.deepEqual(toolCall({ body: { via: 'mcp' } }), { tool: true, callerCwd: undefined });
  assert.deepEqual(toolCall({ body: {}, query: { via: 'mcp' } }), { tool: true, callerCwd: undefined });
  assert.deepEqual(toolCall({ body: { caller_cwd: '/work/app' } }), { tool: true, callerCwd: '/work/app' });
  assert.deepEqual(toolCall({ body: {}, query: { caller_cwd: '/work/app' } }), { tool: true, callerCwd: '/work/app' });
  for (const body of [{}, { via: 'hook' }, { via: 'MCP' }, { via: true }, { caller_cwd: '' }, { caller_cwd: 7 }, { tool_name: 'undertow_ingest' }, { cwd: '/work/app' }]) {
    assert.equal(toolCall({ body }).tool, false, JSON.stringify(body));
  }
  assert.equal(toolCall({}).tool, false);
  assert.equal(toolCall(undefined).tool, false);
});

test('ingestIntent: a hook payload is involuntary, whatever else it carries', () => {
  assert.deepEqual(ingestIntent({ body: hookBody('s-1') }), { deliberate: false });
  assert.deepEqual(ingestIntent({ body: { session_id: 's-1', tool_name: 'undertow_ingest' } }), { deliberate: false }, 'a tool name does not make it deliberate');
  assert.deepEqual(ingestIntent({ body: { session_id: 's-1', tool_name: 'note' } }), { deliberate: false }, 'nor does a missing hook_event_name');
  assert.deepEqual(ingestIntent({ body: { session_id: 's-1', via: 'api' } }), { deliberate: false });
  assert.deepEqual(ingestIntent({ body: {} }), { deliberate: false });
});

test('ingestIntent: a tool call is deliberate, and accepted only with a real session id', () => {
  assert.deepEqual(ingestIntent({ body: { session_id: 's-1', via: 'mcp' } }), { deliberate: true, accept: true, reason: null, sessionId: 's-1', callerCwd: undefined });
  assert.deepEqual(ingestIntent({ body: { session_id: 's-1', caller_cwd: '/work/app' } }), { deliberate: true, accept: true, reason: null, sessionId: 's-1', callerCwd: '/work/app' });
  for (const session_id of [undefined, null, '', '   ', 'default', ' default ', 42, {}]) {
    const r = ingestIntent({ body: { session_id, via: 'mcp' } });
    assert.equal(r.deliberate, true);
    assert.equal(r.accept, false, JSON.stringify(session_id));
    assert.match(r.reason, /session_id/);
    assert.equal(r.sessionId, null);
  }
  // A subagent or a tick may write on purpose: agent_id is no reason to refuse.
  assert.equal(ingestIntent({ body: { session_id: 's-1', agent_id: 'sub-1', via: 'mcp' } }).accept, true);
});

// --- deliberate: accepted from any session, handled live ---

test('deliberate from an agent-flagged session is handled live; the same session\'s hook ingest is still dropped', async () => {
  initKeeper();
  const sid = id('dl-agent');
  keeper.setTier(sid, 'conscious');
  keeper.markAgent(sid, 'worker-a');

  const hook = await send(hookBody(sid));
  assert.deepEqual(hook.answers, [{}]);
  assert.equal(hook.handled.length, 0, 'involuntary ingest from an agent session writes nothing');

  const r = await send(toolBody(sid));
  assert.deepEqual(r.answers, [{ status: 'accepted' }]);
  assert.equal(r.handled.length, 1);
  assert.equal(r.handled[0].writeNamespace, null, 'the live graph, not quarantine');
  assert.deepEqual(r.handled[0].skipCommandPatterns, ['say-aloud'], 'the skip patterns still apply');
  assert.equal(r.handled[0].req_body.tool_response, 'A fact about apples worth keeping.');
  assert.deepEqual(r.keeperCalls, [], 'no tier gate, no habituation, no agent gate, no activity credit');
});

test('deliberate from a candidate session is handled; its hook ingest is still gated', async () => {
  initKeeper();
  const sid = id('dl-cand');
  keeper.register(sid, '/work/app');
  assert.equal(keeper.tierOf(sid), 'candidate');

  const hook = await send(hookBody(sid));
  assert.equal(hook.handled.length, 0);

  const r = await send(toolBody(sid));
  assert.deepEqual(r.answers, [{ status: 'accepted' }]);
  assert.equal(r.handled.length, 1);
  assert.equal(r.handled[0].writeNamespace, null);
  assert.equal(keeper.tierOf(sid), 'candidate', 'a deliberate write earns no promotion');
});

test('deliberate from drone and observer sessions is handled live, never forced to quarantine', async () => {
  initKeeper();
  for (const tier of ['drone', 'observer']) {
    const sid = id(`dl-${tier}`);
    keeper.setTier(sid, tier);
    const r = await send(toolBody(sid));
    assert.deepEqual(r.answers, [{ status: 'accepted' }], tier);
    assert.equal(r.handled.length, 1, tier);
    assert.equal(r.handled[0].writeNamespace, null, tier);
  }
  // A namespace the client declares is kept, as for a hook ingest.
  const own = await send(toolBody(id('dl-ns'), { namespace: 'Work' }));
  assert.equal(own.handled[0].writeNamespace, 'work');
});

test('deliberate from a session the Keeper has never seen is handled and leaves no trace in the ledger', async () => {
  initKeeper();
  const sid = id('dl-unknown');
  const before = keeper.snapshot();
  const r = await send(toolBody(sid));
  assert.deepEqual(r.answers, [{ status: 'accepted' }]);
  assert.equal(r.handled.length, 1);
  assert.equal(keeper.knows(sid), false, 'no ledger entry was created');
  const after = keeper.snapshot();
  assert.equal(after.ledgerSize, before.ledgerSize);
  assert.equal(after.registered, before.registered);
  assert.equal(after.fastPathed, before.fastPathed);
  // The session's own state is not created either: Gobble gets a read-only view.
  assert.deepEqual(r.handled[0].getSession(sid), { currentProject: null });
  assert.deepEqual(r.sessionsMade, []);
});

test('caller_cwd alone makes an ingest deliberate', async () => {
  initKeeper();
  const sid = id('dl-cwd');
  const { via, ...noVia } = toolBody(sid);
  const r = await send({ ...noVia, caller_cwd: '/Work/App' });
  assert.deepEqual(r.answers, [{ status: 'accepted' }]);
  assert.equal(r.handled.length, 1);
  assert.deepEqual(r.keeperCalls, []);
});

test('a deliberate ingest that carries agent_id is accepted', async () => {
  initKeeper();
  const r = await send(toolBody(id('dl-sub'), { agent_id: 'sub-1' }));
  assert.deepEqual(r.answers, [{ status: 'accepted' }]);
  assert.equal(r.handled.length, 1);
});

test('deliberate on a repeat-habituated turn is handled; the hook ingest of that turn is still skipped', async () => {
  initKeeper();
  const sid = id('dl-repeat');
  keeper.recordPrompt(sid, '/work/app', 'conscious', 'tick tock');
  keeper.recordPrompt(sid, '/work/app', 'conscious', 'tick tock');
  assert.equal(keeper.turnHabituation(sid), 'repeat');
  assert.equal((await send(hookBody(sid))).handled.length, 0);
  const r = await send(toolBody(sid));
  assert.deepEqual(r.answers, [{ status: 'accepted' }]);
  assert.equal(r.handled.length, 1);
});

// --- deliberate: refused ---

test('deliberate without a session id, or as "default", is refused and reaches nothing', async () => {
  initKeeper();
  for (const session_id of [undefined, '', '  ', 'default', 7]) {
    const r = await send(toolBody(session_id));
    assert.equal(r.answers.length, 1);
    assert.equal(r.answers[0].status, 'refused', JSON.stringify(session_id));
    assert.match(r.answers[0].reason, /session_id/);
    assert.equal(r.handled.length, 0, 'handleIngest is not called');
    assert.deepEqual(r.keeperCalls, [], 'nothing is filed under a default session');
    assert.equal(r.logs.length, 1);
    assert.match(r.logs[0].message, /^deliberate ingest refused: .*session_id/);
  }
  // The same with caller_cwd as the mark.
  const c = await send({ tool_name: 'note', tool_response: 'x', caller_cwd: '/work/app' });
  assert.equal(c.answers[0].status, 'refused');
  assert.equal(c.handled.length, 0);
});

test('deliberate while Undertow is disabled is refused, and says so', async () => {
  initKeeper();
  const r = await send(toolBody(id('dl-disabled')), { enabled: false });
  assert.deepEqual(r.answers, [{ status: 'refused', reason: 'Undertow is disabled' }]);
  assert.equal(r.handled.length, 0);
  // A hook call while disabled: answered {} and nothing else, as before.
  const h = await send(hookBody(id('dl-disabled-hook')), { enabled: false });
  assert.deepEqual(h.answers, [{}]);
  assert.deepEqual(h.keeperCalls, []);
  assert.deepEqual(h.logs, []);
});

test('tier off still cannot write on purpose: the guard refuses before the route', () => {
  initKeeper({ cwdRules: [{ pattern: 'excluded-folder', tier: 'off' }] });
  const sid = id('dl-off');
  keeper.register(sid, '/work/excluded-folder/project');
  assert.equal(keeper.tierOf(sid), 'off');
  const guard = offGuard();
  const through = (body) => {
    const out = { nexted: false, status: 200 };
    const res = { status(code) { out.status = code; return res; }, json() { return res; } };
    guard({ method: 'POST', path: '/undertow/ingest', body, query: {} }, res, () => { out.nexted = true; });
    return out;
  };
  assert.deepEqual(through(toolBody(sid)), { nexted: false, status: 403 }, 'an off session');
  assert.deepEqual(through(toolBody(id('dl-off-other'), { cwd: '/work/excluded-folder/x' })), { nexted: false, status: 403 }, 'an off folder, by cwd');
  const { via, ...noVia } = toolBody(id('dl-off-other2'));
  assert.deepEqual(through({ ...noVia, caller_cwd: '/work/excluded-folder/x' }), { nexted: false, status: 403 }, 'an off folder, by caller_cwd');
  // An ordinary folder passes the guard.
  assert.equal(through(toolBody(id('dl-on'))).nexted, true);
});

test('an off session\'s hook ingest is answered {} and dropped by the route, as before', async () => {
  initKeeper({ cwdRules: [{ pattern: 'excluded-folder', tier: 'off' }] });
  const sid = id('dl-off-hook');
  keeper.register(sid, '/work/excluded-folder/project');
  const r = await send(hookBody(sid, { cwd: '/work/excluded-folder/project' }));
  assert.deepEqual(r.answers, [{}]);
  assert.equal(r.handled.length, 0);
  assert.equal(r.logs[0].message, `gated: off session ${sid.slice(0, 8)} — ingest dropped`);
});

// --- deliberate: not activity, and the log line ---

test('a deliberate ingest is not involuntary activity and is logged once without content', async () => {
  initKeeper({ agenticToolEvents: 2, agenticMinHours: 1e-9 });
  const sid = id('dl-activity');
  keeper.register(sid, '/work/app');
  keeper.recordPrompt(sid, '/work/app', undefined, 'one real prompt');
  // Far more deliberate writes than the tool volume that would promote the session.
  let last;
  for (let i = 0; i < 5; i++) last = await send(toolBody(sid, { hook_event_name: 'PostToolUse' }));
  assert.deepEqual(last.keeperCalls, [], 'recordToolEvent and noteHook are not called');
  assert.equal(keeper.tierOf(sid), 'candidate', 'no promotion by tool volume');
  assert.equal(keeper.fromHooks(sid), false, 'no hook was noted');
  assert.deepEqual(last.logs, [{ endpoint: 'keeper', level: 'info', message: `deliberate ingest accepted: session ${sid.slice(0, 8)}, tool note`, data: undefined }]);
  // The same volume through the hook does promote: the counter is the hook's alone.
  await new Promise(r => setTimeout(r, 20));
  await send(hookBody(sid));
  await send(hookBody(sid));
  assert.equal(keeper.tierOf(sid), 'conscious');
});

// --- deliberate: through the real Gobble (project tag, namespace, filters) ---

const CREATE_REPLY = { response: { content: [{ text: JSON.stringify({ action: 'create', neuron: { name: 'Apple storage', node_type: 'fact', tier: 'T2_working', flash_summary: 'Apples keep longest in a cold, humid place', body: 'Apples last for months when stored cold and humid. Warm, dry air makes them shrivel. One bad apple speeds up the rest.' } }) }] } };

async function throughGobble(body, opts = {}) {
  const cypher = [];
  let asked = 0;
  const handleIngest = (args) => realHandleIngest({
    ...args,
    runCypher: async (q, params) => { cypher.push({ q, params }); return []; },
    callAnthropic: async () => { asked++; return opts.reply === undefined ? CREATE_REPLY : opts.reply; },
    embedNeuron: async () => {},
    log: () => {},
  });
  const r = await send(body, { ...opts, handleIngest });
  return { r, asked: () => asked, created: cypher.filter(c => /CREATE \(n:Neuron/.test(c.q)).map(c => c.params) };
}

test('project tag of a deliberate write: the session\'s known project, else the caller\'s folder, else general', async () => {
  initKeeper();
  const none = await throughGobble(toolBody(id('dl-proj-none')));
  assert.equal(none.created.length, 1);
  assert.equal(none.created[0].project, 'general');
  assert.equal(none.created[0].ns, null, 'written to the live graph');
  assert.equal(none.created[0].name, 'Apple storage');

  const byCaller = await throughGobble(toolBody(id('dl-proj-caller'), { caller_cwd: '/Work/App', cwd: '/work/other' }));
  assert.equal(byCaller.created[0].project, '/work/app');

  const byCwd = await throughGobble(toolBody(id('dl-proj-cwd'), { cwd: '/Work/Other' }));
  assert.equal(byCwd.created[0].project, '/work/other');

  const known = await throughGobble(toolBody(id('dl-proj-known'), { caller_cwd: '/work/app' }), { knownProject: '/work/first' });
  assert.equal(known.created[0].project, '/work/first');
  assert.deepEqual(known.r.sessionsMade, [], 'the session state is read, never created');
});

test('Gobble\'s filters and the model\'s judgement still apply to a deliberate write', async () => {
  initKeeper();
  const sid = id('dl-filters');
  const noise = await throughGobble(toolBody(sid, { tool_name: 'Read' }));
  assert.deepEqual(noise.r.answers, [{ status: 'accepted' }], 'accepted means taken for evaluation');
  assert.equal(noise.asked(), 0, 'filtered as noise before the model');
  assert.equal(noise.created.length, 0);

  const pattern = await throughGobble(toolBody(sid, { tool_input: { command: 'say-aloud hello' } }));
  assert.equal(pattern.asked(), 0, 'a skip pattern still filters');
  assert.equal(pattern.created.length, 0);

  const thin = await throughGobble(toolBody(sid), { reply: { response: { content: [{ text: '{"action":"skip"}' }] } } });
  assert.equal(thin.asked(), 1);
  assert.equal(thin.created.length, 0, 'the model may skip thin input');
});

// --- involuntary: unchanged ---

test('involuntary from a conscious human session is handled as before', async () => {
  initKeeper();
  const sid = id('iv-human');
  keeper.setTier(sid, 'conscious');
  const r = await send(hookBody(sid, { namespace: 'Work' }));
  assert.deepEqual(r.answers, [{}]);
  assert.deepEqual(r.keeperCalls, ['recordToolEvent', 'noteHook', 'tierOf', 'turnHabituation', 'ingestDecision', 'askRoster']);
  assert.deepEqual(r.logs.map(l => l.message), ['PostToolUse']);
  assert.equal(r.handled.length, 1);
  assert.equal(r.handled[0].writeNamespace, 'work');
  assert.equal(r.handled[0].getSession, r.realGetSession, 'the real session state, as before');
  assert.deepEqual(r.handled[0].skipCommandPatterns, ['say-aloud']);
  assert.equal(keeper.fromHooks(sid), true, 'the hook is noted');
});

test('involuntary from an observer session still writes to quarantine', async () => {
  initKeeper();
  const sid = id('iv-observer');
  keeper.setTier(sid, 'observer');
  const r = await send(hookBody(sid, { namespace: 'work' }));
  assert.equal(r.handled.length, 1);
  assert.equal(r.handled[0].writeNamespace, 'quarantine');
});

test('involuntary from an agent session: answered {}, counted, not handled', async () => {
  initKeeper();
  const sid = id('iv-agent');
  keeper.setTier(sid, 'conscious');
  keeper.markAgent(sid, 'worker-a');
  const before = keeper.snapshot().agentIngestsDropped;
  const r = await send(hookBody(sid));
  assert.deepEqual(r.answers, [{}]);
  assert.equal(r.handled.length, 0);
  assert.deepEqual(r.keeperCalls, ['recordToolEvent', 'noteHook', 'tierOf', 'turnHabituation', 'ingestDecision', 'askRoster']);
  assert.equal(keeper.snapshot().agentIngestsDropped, before + 1);
  assert.deepEqual(r.logs, [], 'the route itself logs nothing for this drop (the Keeper logs the first one)');
});

test('involuntary from a candidate session: answered {}, gated, not handled', async () => {
  initKeeper();
  const sid = id('iv-cand');
  keeper.register(sid, '/work/app');
  const before = keeper.snapshot().fastPathed;
  const r = await send(hookBody(sid));
  assert.deepEqual(r.answers, [{}]);
  assert.equal(r.handled.length, 0);
  assert.deepEqual(r.keeperCalls, ['recordToolEvent', 'noteHook', 'tierOf', 'countFastPath']);
  assert.deepEqual(r.logs, [{ endpoint: 'keeper', level: 'info', message: `gated: candidate session ${sid.slice(0, 8)} — ingest dropped`, data: undefined }]);
  assert.equal(keeper.snapshot().fastPathed, before + 1);
});

test('involuntary from a session a roster could not answer for: answered {}, counted, not handled', async () => {
  initKeeper({ agentRosters: [ROSTER_URL], agentRosterUnreachable: 'hold' });
  const sid = id('iv-roster');
  keeper.setTier(sid, 'conscious');
  const before = keeper.snapshot().unknownIngestsDropped;
  const r = await send(hookBody(sid), { rosterDown: true });
  assert.deepEqual(r.answers, [{}]);
  assert.equal(r.handled.length, 0);
  assert.deepEqual(r.keeperCalls, ['recordToolEvent', 'noteHook', 'tierOf', 'turnHabituation', 'ingestDecision', 'askRoster']);
  assert.equal(keeper.snapshot().unknownIngestsDropped, before + 1);
  // The deliberate write from that same session asks no roster and is handled.
  const d = await send(toolBody(sid), { rosterDown: true });
  assert.equal(d.handled.length, 1);
  assert.deepEqual(d.keeperCalls, []);
  initKeeper();
});

test('involuntary on a repeat-habituated turn: answered {}, skipped, not handled', async () => {
  initKeeper();
  const sid = id('iv-repeat');
  keeper.recordPrompt(sid, '/work/app', 'conscious', 'same beat');
  keeper.recordPrompt(sid, '/work/app', 'conscious', 'same beat');
  const r = await send(hookBody(sid));
  assert.deepEqual(r.answers, [{}]);
  assert.equal(r.handled.length, 0);
  assert.deepEqual(r.keeperCalls, ['recordToolEvent', 'noteHook', 'tierOf', 'turnHabituation', 'countFastPath']);
  assert.deepEqual(r.logs, [{ endpoint: 'keeper', level: 'info', message: `habituated turn (repeat) - skipped ingest (${sid.slice(0, 8)})`, data: undefined }]);
});

test('a via other than mcp, a tool name, or no hook_event_name: still the involuntary path', async () => {
  initKeeper();
  const sid = id('iv-via');
  keeper.register(sid, '/work/app');
  const { hook_event_name, ...noEvent } = hookBody(sid);
  for (const body of [hookBody(sid, { via: 'hook' }), hookBody(sid, { via: 'MCP' }), hookBody(sid, { caller_cwd: '' }), { ...noEvent, tool_name: 'undertow_ingest' }, { ...noEvent, tool_name: 'mcp__memory__undertow_ingest' }]) {
    const r = await send(body);
    assert.deepEqual(r.answers, [{}], JSON.stringify(body));
    assert.equal(r.handled.length, 0);
    assert.deepEqual(r.keeperCalls.slice(0, 3), ['recordToolEvent', 'noteHook', 'tierOf']);
    assert.match(r.logs[0].message, /^gated: candidate session/);
  }
  // With no session id the hook path still files under 'default', as before.
  const r = await send({ tool_name: 'Edit', tool_response: 'ok' });
  assert.deepEqual(r.answers, [{}]);
  assert.match(r.logs[0].message, /^gated: candidate session default — ingest dropped$/);
});
