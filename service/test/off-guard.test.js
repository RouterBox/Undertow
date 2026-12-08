// Tier 'off' excludes a folder or a session from Undertow entirely. The hook routes already
// return nothing for an off session; this guard refuses everything else (the
// MCP tools' routes and plain HTTP) when the request names an off cwd or an off
// session. Stubs only: no Neo4j, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import keeper, { offGuard } from '../daemons/keeper.js';

// The Keeper persists its ledger to disk, so ids are unique per run.
const RUN = Date.now().toString(36);
const OFF_CWD = '/work/excluded-folder/project';
const DRONE_CWD = '/work/robot-farm/job';
const HOOK_ROUTES = ['/undertow/query', '/undertow/session-start', '/undertow/ingest', '/undertow/summarize', '/undertow/rehydrate'];

function init(extra = {}) {
  keeper.init({ daemonConfig: { cwdRules: [{ pattern: 'excluded-folder', tier: 'off' }, { pattern: 'robot-farm', tier: 'drone' }], ...extra }, log: () => {} });
}

// Run the guard against a fake request; says what the client would get.
function send(guard, { method = 'GET', path, body, query } = {}) {
  const out = { nexted: false, status: 200, json: undefined };
  const res = { status(code) { out.status = code; return res; }, json(payload) { out.json = payload; return res; } };
  guard({ method, path, body, query }, res, () => { out.nexted = true; });
  return out;
}

test('helpers: cwdIsOff follows the cwd rules; sessionIsOff reads the ledger and never creates an entry', () => {
  init();
  assert.equal(keeper.cwdIsOff(OFF_CWD), true);
  assert.equal(keeper.cwdIsOff('D:\\Work\\Excluded-Folder\\x'), true, 'case-insensitive, like the rules');
  assert.equal(keeper.cwdIsOff(DRONE_CWD), false);
  assert.equal(keeper.cwdIsOff('/work/app'), false);
  assert.equal(keeper.cwdIsOff(undefined), false);
  const unknown = `off-unknown-${RUN}`;
  assert.equal(keeper.sessionIsOff(unknown), false);
  assert.equal(keeper.tierOf(unknown), 'candidate', 'asking did not create a ledger entry with a tier');
  const sid = `off-sess-${RUN}`;
  keeper.register(sid, OFF_CWD);
  assert.equal(keeper.tierOf(sid), 'off');
  assert.equal(keeper.sessionIsOff(sid), true);
});

test('an MCP query from an off folder, with no session id, is refused', () => {
  init();
  const logs = [];
  const guard = offGuard({ log: (...a) => logs.push(a) });
  const r = send(guard, { method: 'POST', path: '/undertow/query', body: { via: 'mcp', cwd: OFF_CWD, prompt: 'what do you know' } });
  assert.equal(r.nexted, false);
  assert.equal(r.status, 403);
  assert.match(r.json.error, /excluded from Undertow/);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1], 'warn');
  assert.doesNotMatch(JSON.stringify(logs[0]), /excluded-folder/, 'the log says a rule matched, not which folder');
});

test('an off session id is refused on the tool and HTTP routes', () => {
  init();
  const sid = `off-routes-${RUN}`;
  keeper.register(sid, OFF_CWD);
  const guard = offGuard();
  for (const path of ['/undertow/neuron', '/undertow/held', '/undertow/stats', '/undertow/logs', '/undertow/patterns', '/undertow/health']) {
    const r = send(guard, { method: 'GET', path, query: { session_id: sid } });
    assert.equal(r.status, 403, path);
    assert.equal(r.nexted, false, path);
  }
  for (const path of ['/undertow/chase', '/undertow/feedback', '/undertow/correct']) {
    const r = send(guard, { method: 'POST', path, body: { session_id: sid, neuron: 'n' } });
    assert.equal(r.status, 403, path);
  }
  // The folder alone is enough, with no session id at all.
  assert.equal(send(guard, { method: 'GET', path: '/undertow/stats', query: { via: 'mcp', cwd: OFF_CWD } }).status, 403);
  assert.equal(send(guard, { method: 'POST', path: '/undertow/chase', body: { via: 'mcp', cwd: OFF_CWD, neuron: 'n' } }).status, 403);
});

test('hook calls are left to their routes, which already answer an off session with nothing', () => {
  init();
  const sid = `off-hooks-${RUN}`;
  keeper.register(sid, OFF_CWD);
  const guard = offGuard();
  for (const path of HOOK_ROUTES) {
    const r = send(guard, { method: 'POST', path, body: { session_id: sid, cwd: OFF_CWD, hook_event_name: 'Stop' } });
    assert.equal(r.nexted, true, path);
    assert.equal(r.json, undefined, path);
  }
  // ...but a tool call to a hook route (via 'mcp') is not a hook: refused.
  assert.equal(send(guard, { method: 'POST', path: '/undertow/ingest', body: { via: 'mcp', session_id: sid } }).status, 403);
});

test('everyone else is unaffected: ordinary folder, drone folder, no cwd, unknown session', () => {
  init();
  const logs = [];
  const guard = offGuard({ log: (...a) => logs.push(a) });
  const cases = [
    { method: 'POST', path: '/undertow/query', body: { via: 'mcp', cwd: '/work/app', prompt: 'q' } },
    { method: 'POST', path: '/undertow/query', body: { via: 'mcp', cwd: DRONE_CWD, prompt: 'q' } },
    { method: 'GET', path: '/undertow/stats', query: { via: 'mcp' } },
    { method: 'GET', path: '/undertow/stats' },
    { method: 'GET', path: '/undertow/neuron', query: { name: 'n', session_id: `off-nobody-${RUN}` } },
    { method: 'POST', path: '/undertow/chase', body: { neuron: 'n', cwd: DRONE_CWD } },
    { method: 'POST', path: '/mcp', body: { jsonrpc: '2.0', method: 'tools/list' } },
  ];
  for (const c of cases) assert.equal(send(guard, c).nexted, true, `${c.method} ${c.path}`);
  assert.equal(logs.length, 0);
});

test('with the Keeper disabled nothing is refused', () => {
  init({ enabled: false });
  const guard = offGuard();
  assert.equal(send(guard, { method: 'GET', path: '/undertow/stats', query: { cwd: OFF_CWD } }).nexted, true);
  init({ enabled: true });
});

test('refusals are logged at most once a minute per route', () => {
  init();
  const logs = [];
  let t = 1_000_000;
  const guard = offGuard({ log: (...a) => logs.push(a), now: () => t });
  const req = { method: 'GET', path: '/undertow/stats', query: { cwd: OFF_CWD, session_id: 'abcdefgh-rest-of-id' } };
  for (let i = 0; i < 5; i++) assert.equal(send(guard, req).status, 403);
  assert.equal(logs.length, 1);
  assert.match(String(logs[0][3]?.detail), /session abcdefgh$/, 'only the 8-character session prefix');
  send(guard, { ...req, path: '/undertow/logs' });
  assert.equal(logs.length, 2, 'another route logs on its own clock');
  t += 60_000;
  send(guard, req);
  assert.equal(logs.length, 3);
});

test('caller_cwd (the folder the standalone MCP server reports) is read by the guard, on tool and hook routes alike', () => {
  init();
  const guard = offGuard();
  // A tool call to the query route from an off folder: no session id, no via, only caller_cwd.
  const q = send(guard, { method: 'POST', path: '/undertow/query', body: { prompt: 'anything', caller_cwd: OFF_CWD } });
  assert.equal(q.status, 403);
  assert.equal(q.nexted, false);
  // GET tool routes carry it in the query string.
  for (const path of ['/undertow/neuron', '/undertow/held', '/undertow/stats', '/undertow/logs']) {
    const r = send(guard, { path, query: { caller_cwd: OFF_CWD } });
    assert.equal(r.status, 403, path);
  }
  // An ordinary or drone folder passes, on hook routes and tool routes.
  for (const cwd of ['/work/app', DRONE_CWD]) {
    assert.equal(send(guard, { method: 'POST', path: '/undertow/query', body: { prompt: 'x', caller_cwd: cwd } }).nexted, true);
    assert.equal(send(guard, { path: '/undertow/stats', query: { caller_cwd: cwd } }).nexted, true);
  }
});

test("the manual override can lift an 'off': POST /undertow/keeper names the session it changes, not the caller", () => {
  init();
  const guard = offGuard();
  const sid = `off-lift-${RUN}`;
  keeper.setTier(sid, 'off');
  assert.equal(keeper.sessionIsOff(sid), true);
  // Every other route refuses this session...
  assert.equal(send(guard, { method: 'POST', path: '/undertow/chase', body: { session_id: sid, neuron: 'n' } }).status, 403);
  // ...the override route lets the request through, so the tier can be changed back.
  const r = send(guard, { method: 'POST', path: '/undertow/keeper', body: { session_id: sid, tier: 'conscious' } });
  assert.equal(r.nexted, true);
  assert.equal(r.status, 200);
  keeper.setTier(sid, 'conscious'); // what the route does next
  assert.equal(keeper.sessionIsOff(sid), false);
  assert.equal(send(guard, { method: 'POST', path: '/undertow/chase', body: { session_id: sid, neuron: 'n' } }).nexted, true);
  // A request that names an off folder is still refused there, as everywhere.
  assert.equal(send(guard, { method: 'POST', path: '/undertow/keeper', body: { session_id: sid, tier: 'conscious', cwd: OFF_CWD } }).status, 403);
});

test('the query gate and the off guard recognise a tool call by the same rule (via mcp, or caller_cwd)', async () => {
  init();
  const { toolCall } = await import('../daemons/keeper.js');
  // A standalone MCP server that reports its folder and sends no `via`.
  const req = { body: { session_id: `off-gate-${RUN}`, prompt: 'what do we know about the oven', caller_cwd: '/work/app' } };
  assert.equal(toolCall(req).tool, true);
  for (let i = 0; i < 2; i++) {
    const g = keeper.gateQuery(req.body.session_id, req.body.cwd, undefined, req.body.prompt, toolCall(req).tool);
    assert.deepEqual(g, { tier: 'conscious', promoted: false, habituated: false, reason: null }, 'answered, and a repeat is not habituated');
  }
  assert.equal(keeper.knows(req.body.session_id), false, "no ledger entry: it is not counted as a person's prompt");
  // A hook prompt (neither marker) still goes through the turn-taking gate.
  const hook = { body: { session_id: `off-gate-hook-${RUN}`, prompt: 'a person asks' } };
  assert.equal(keeper.gateQuery(hook.body.session_id, undefined, undefined, hook.body.prompt, toolCall(hook).tool).tier, 'candidate');
  assert.equal(keeper.knows(hook.body.session_id), true);
});
