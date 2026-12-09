// The handlers of POST /undertow/chase and POST /undertow/feedback, called the
// way Express calls them, with the real Keeper, held tier, chase reward and
// verdict code behind them. The database is a small in-memory stand-in (below):
// it keeps neurons and answers the handlers' queries from that state, so the
// tests assert on what the caller is told and on what happened to the neurons,
// not on query text. It is not Neo4j: a Cypher error would not show here.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import keeper from '../daemons/keeper.js';
import { resetRosterCache } from '../agent-roster.js';
import { createChaseRoute } from '../chase-route.js';
import { createFeedbackRoute } from '../feedback-route.js';
import { HELD_NAMESPACE } from '../held.js';

const RUN = Date.now().toString(36);
const id = (s) => `route-${s}-${RUN}`;

// Agents are marked by a cwd pattern only: no roster, so no network.
const CFG = { agentCwdPatterns: ['agent-home'] };
const init = (cfg = CFG) => { resetRosterCache(); keeper.init({ daemonConfig: cfg, log: () => {} }); };

// A session as real hooks make it: a prompt, then the hook event noted.
function hookSession(sid, cwd = '/work/app') {
  keeper.recordPrompt(sid, cwd, 'conscious', `a prompt from ${sid}`);
  keeper.noteHook(sid, 'UserPromptSubmit');
  return sid;
}

// The in-memory stand-in for the graph.
function graph(neurons) {
  const g = {
    neurons: neurons.map(n => ({ namespace: null, superseded: null, base_score: 50, times_pursued: 0, times_dismissed: 0, uid: `${n.name}-uid`, flash_summary: `${n.name} summary`, ...n })),
    pursuitDays: 0,
    get(name, ns = null) { return g.neurons.find(n => n.name === name && (n.namespace ?? null) === ns); },
  };
  const inNs = (n, ns) => (ns == null ? n.namespace == null : n.namespace === ns);
  g.runCypher = async (query, p = {}) => {
    const q = query.replace(/\s+/g, ' ');
    if (/MERGE \(day:PursuitDay/.test(q)) { g.pursuitDays++; return []; }
    if (/-\[s:SYNAPSE\]->\(\)/.test(q)) return [];
    // Queries on the held tier: look up, read as a carrier, release.
    if (/n\.namespace = \$held/.test(q)) {
      const m = g.neurons.filter(n => n.namespace === p.held && !n.superseded &&
        (p.uid ? String(n.uid).toLowerCase().startsWith(p.uid) : n.name === p.name)).slice(0, 1);
      if (/SET n\.name = CASE/.test(q)) {
        return m.map(n => {
          const heldName = n.name;
          if (g.neurons.some(l => l !== n && l.name === n.name && l.namespace == null)) n.name = `${n.name} (held ${String(n.uid).slice(0, 8)})`;
          n.namespace = null; n.released_by = p.by;
          return { name: n.name, uid: n.uid, flash_summary: n.flash_summary, held_name: heldName, held_connections: null };
        });
      }
      if (/n\.held_update_of AS target/.test(q)) return m.map(n => ({ uid: n.uid, target: null, flash_summary: n.flash_summary, body: '', reason: null, event_date: null }));
      return m.map(n => ({ name: n.name }));
    }
    if (/MATCH \(n:Neuron \{name: \$name\}\)/.test(q)) {
      const m = g.neurons.filter(n => n.name === p.name && inNs(n, p.ns) && !n.superseded);
      if (/SET n\.times_pursued = n\.times_pursued \+ 1/.test(q)) {
        for (const n of m) { n.times_pursued++; n.base_score = Math.min(100, n.base_score + 15); }
        return m.map(n => ({ 'n.name': n.name, 'n.base_score': n.base_score }));
      }
      if (/SET n\.times_pursued = coalesce/.test(q)) { for (const n of m) { n.times_pursued++; n.base_score = Math.min(100, n.base_score + 10); } return []; }
      if (/SET n\.times_dismissed/.test(q)) { for (const n of m) n.times_dismissed++; return []; }
      if (/SET n\.needs_review = true/.test(q)) { for (const n of m) n.needs_review = true; return []; }
      return m.slice(0, 1).map(n => ({ name: n.name }));
    }
    throw new Error(`the stand-in graph has no answer for: ${q.slice(0, 120)}`);
  };
  return g;
}

// Call a handler with a fake response; returns what the client would get.
async function call(handler, body) {
  const out = { status: 200, json: undefined };
  const res = { status(code) { out.status = code; return res; }, json(payload) { out.json = payload; return res; } };
  await handler({ body }, res);
  return out;
}

function chaseRoute(g, extra = {}) {
  const embedded = [];
  const route = createChaseRoute({
    isEnabled: () => true, runCypher: g.runCypher, randomUUID: () => 'new-uid', log: () => {},
    embedNeuron: async (name) => { embedded.push(name); }, ...extra
  });
  return { route, embedded };
}

function feedbackRoute(g, sessions = new Map(), extra = {}) {
  const embedded = [];
  const route = createFeedbackRoute({
    isEnabled: () => true, sessions, runCypher: g.runCypher, randomUUID: () => 'new-uid', log: () => {},
    embedNeuron: async (name) => { embedded.push(name); }, ...extra
  });
  return { route, embedded, sessions };
}

// ---------- POST /undertow/chase ----------

test('chase: a live neuron is rewarded and the day is counted', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }]);
  const { route } = chaseRoute(g);
  const r = await call(route, { session_id: id('c-live'), neuron: 'Oven runs hot' });
  assert.deepEqual(r, { status: 200, json: { status: 'chased', neuron: 'Oven runs hot' } });
  assert.equal(g.get('Oven runs hot').base_score, 65);
  assert.equal(g.get('Oven runs hot').times_pursued, 1);
  assert.equal(g.pursuitDays, 1);
});

test('chase: refused inputs and the disabled switch', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }]);
  assert.deepEqual(await call(chaseRoute(g).route, { session_id: 's' }), { status: 400, json: { error: 'neuron name required' } });
  assert.equal((await call(chaseRoute(g).route, { session_id: 's', uid: 'not-a-uid!' })).status, 400, 'a uid that is not uid-shaped is not a uid');
  assert.deepEqual(await call(chaseRoute(g, { isEnabled: () => false }).route, { neuron: 'Oven runs hot' }), { status: 200, json: { status: 'disabled' } });
  const missing = await call(chaseRoute(g).route, { session_id: 's', neuron: 'No such neuron' });
  assert.equal(missing.status, 404);
  assert.match(missing.json.error, /no live neuron named "No such neuron"/);
  assert.equal(g.pursuitDays, 0, 'nothing counted for a miss');
});

test('chase: a uid sent along with the name of a LIVE neuron is an ordinary chase of that neuron', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot', uid: 'aaaaaaaa0001' }]);
  const { route } = chaseRoute(g);
  // The caller passes the live neuron's own uid (as a neighbourhood read shows it). No session the Keeper knows.
  const r = await call(route, { session_id: id('c-live-uid'), neuron: 'Oven runs hot', uid: 'aaaaaaaa' });
  assert.deepEqual(r.json, { status: 'chased', neuron: 'Oven runs hot' }, "not status 'held', not 404");
  assert.equal(g.get('Oven runs hot').base_score, 65);
});

test('chase: a uid that matches no held neuron, with no name, matches nothing', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot', uid: 'aaaaaaaa0001' }]);
  const r = await call(chaseRoute(g).route, { session_id: hookSession(id('c-uid-miss')), uid: 'aaaaaaaa' });
  assert.equal(r.status, 404);
  assert.equal(r.json.error, 'no held neuron matched');
  assert.equal(g.get('Oven runs hot').base_score, 50);
});

test("chase: an empty-string session_id means the live graph, not a namespace called ''", async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }]);
  const r = await call(chaseRoute(g).route, { neuron: 'Oven runs hot', session_id: '' });
  assert.deepEqual(r, { status: 200, json: { status: 'chased', neuron: 'Oven runs hot' } });
  // The same when the session's known namespace is an empty value.
  const r2 = await call(chaseRoute(g, { sessionNamespace: () => '' }).route, { neuron: 'Oven runs hot', session_id: 's' });
  assert.equal(r2.json.status, 'chased');
});

test('chase: in a client namespace the reward lands there and the held tier is not consulted', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }, { name: 'Oven runs hot', namespace: 'team-a', uid: 'team-uid' }, { name: 'Held only', namespace: HELD_NAMESPACE }]);
  const r = await call(chaseRoute(g).route, { neuron: 'Oven runs hot', namespace: 'team-a', session_id: hookSession(id('c-ns')) });
  assert.equal(r.json.status, 'chased');
  assert.equal(g.get('Oven runs hot', 'team-a').base_score, 65);
  assert.equal(g.get('Oven runs hot').base_score, 50, 'the live neuron of the same name is untouched');
  const held = await call(chaseRoute(g).route, { neuron: 'Held only', namespace: 'team-a', session_id: hookSession(id('c-ns2')) });
  assert.equal(held.status, 404, 'a held neuron is not reachable from a client namespace');
  assert.equal(g.get('Held only', HELD_NAMESPACE).namespace, HELD_NAMESPACE);
});

test('chase: a held neuron is released and rewarded when a hook-driven human session chases it by name', async () => {
  init();
  const g = graph([{ name: 'Gate needs a timeout', namespace: HELD_NAMESPACE, uid: 'bbbbbbbb0001' }]);
  const { route, embedded } = chaseRoute(g);
  const r = await call(route, { session_id: hookSession(id('c-release')), neuron: 'Gate needs a timeout' });
  assert.deepEqual(r.json, { status: 'chased', neuron: 'Gate needs a timeout', released: true, connections_created: 0 });
  const n = g.get('Gate needs a timeout');
  assert.ok(n, 'it is in the live graph now');
  assert.equal(n.released_by, 'chase');
  assert.equal(n.base_score, 65);
  assert.deepEqual(embedded, ['Gate needs a timeout'], 'embedded on release');
});

test('chase: a held neuron stays held when the caller is an agent session, an unknown session or sends no session id', async () => {
  init();
  const g = graph([{ name: 'Gate needs a timeout', namespace: HELD_NAMESPACE }]);
  const { route, embedded } = chaseRoute(g);
  const agent = hookSession(id('c-agent'), '/srv/agent-home/job');
  for (const body of [
    { session_id: agent, neuron: 'Gate needs a timeout' },
    { session_id: id('c-nobody'), neuron: 'Gate needs a timeout' },
    { neuron: 'Gate needs a timeout' },
  ]) {
    const r = await call(route, body);
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'held');
    assert.equal(r.json.released, false);
    assert.ok(r.json.reason);
  }
  const n = g.get('Gate needs a timeout', HELD_NAMESPACE);
  assert.ok(n, 'still held');
  assert.equal(n.base_score, 50, 'not rewarded');
  assert.deepEqual(embedded, []);
  assert.equal(g.pursuitDays, 0);
});

test('chase: by uid, a held neuron is released even when a live neuron has its name; by that name alone the live one is chased', async () => {
  init();
  const g = graph([
    { name: 'Gate needs a timeout', uid: 'cccccccc0001' },
    { name: 'Gate needs a timeout', namespace: HELD_NAMESPACE, uid: 'dddddddd0001' },
  ]);
  const { route } = chaseRoute(g);
  const sid = hookSession(id('c-uid'));
  const byName = await call(route, { session_id: sid, neuron: 'Gate needs a timeout' });
  assert.deepEqual(byName.json, { status: 'chased', neuron: 'Gate needs a timeout' });
  assert.ok(g.get('Gate needs a timeout', HELD_NAMESPACE), 'the held one was not touched');
  const byUid = await call(route, { session_id: sid, neuron: 'Gate needs a timeout', uid: 'DDDDDDDD' });
  assert.equal(byUid.json.released, true);
  assert.equal(byUid.json.renamed, true);
  assert.equal(byUid.json.neuron, 'Gate needs a timeout (held dddddddd)');
  assert.equal(g.get('Gate needs a timeout (held dddddddd)').base_score, 65);
  assert.equal(g.neurons.filter(n => n.namespace === HELD_NAMESPACE).length, 0);
});

// ---------- POST /undertow/feedback ----------

test('feedback: refused inputs and the disabled switch', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }]);
  assert.equal((await call(feedbackRoute(g).route, { verdict: 'used' })).status, 400);
  assert.equal((await call(feedbackRoute(g).route, { neuron: 'Oven runs hot', verdict: 'great' })).status, 400);
  assert.deepEqual((await call(feedbackRoute(g, new Map(), { isEnabled: () => false }).route, { neuron: 'Oven runs hot', verdict: 'used' })).json, { status: 'disabled' });
  const missing = await call(feedbackRoute(g).route, { neuron: 'No such neuron', verdict: 'used' });
  assert.equal(missing.status, 404);
});

test('feedback: a session that was shown the neuron gets the verdict recorded for its next Stop, and the neuron is not touched yet', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }]);
  const sid = id('f-shown');
  const sessions = new Map([[sid, { pendingFlashes: [{ sourceNeurons: ['Oven runs hot'] }], lastActivity: 5 }]]);
  // No session_id sent: the most recent session that was shown the neuron is found.
  const r = await call(feedbackRoute(g, sessions).route, { neuron: 'Oven runs hot', verdict: 'wrong', note: 'it runs cold' });
  assert.equal(r.json.status, 'recorded');
  assert.equal(r.json.session, sid);
  assert.equal(sessions.get(sid).explicitFeedback['Oven runs hot'].verdict, 'wrong');
  assert.equal(sessions.get(sid).explicitFeedback['Oven runs hot'].note, 'it runs cold');
  assert.equal(g.get('Oven runs hot').times_dismissed, 0);
});

test('feedback: with no matching session the verdict is applied to the live neuron directly', async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }, { name: 'Stale claim' }]);
  const used = await call(feedbackRoute(g).route, { neuron: 'Oven runs hot', verdict: 'used', session_id: id('f-direct') });
  assert.equal(used.json.status, 'applied_directly');
  assert.equal('held' in used.json, false);
  assert.equal(g.get('Oven runs hot').base_score, 60);
  const wrong = await call(feedbackRoute(g).route, { neuron: 'Stale claim', verdict: 'wrong' });
  assert.equal(wrong.json.status, 'applied_directly');
  assert.equal(g.get('Stale claim').times_dismissed, 1);
  assert.equal(g.get('Stale claim').needs_review, true);
});

test("feedback: an empty-string session_id means the live graph, not a namespace called ''", async () => {
  init();
  const g = graph([{ name: 'Oven runs hot' }]);
  const r = await call(feedbackRoute(g).route, { neuron: 'Oven runs hot', verdict: 'useful', session_id: '' });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'applied_directly');
  assert.equal(g.get('Oven runs hot').times_pursued, 1);
});

test('feedback: used/useful from a hook-driven human session releases a held neuron', async () => {
  init();
  const g = graph([{ name: 'Gate needs a timeout', namespace: HELD_NAMESPACE }]);
  const { route, embedded } = feedbackRoute(g);
  const r = await call(route, { neuron: 'Gate needs a timeout', verdict: 'useful', session_id: hookSession(id('f-release')) });
  assert.equal(r.json.status, 'applied_directly');
  assert.equal(r.json.released, true);
  assert.equal(r.json.held, false);
  const n = g.get('Gate needs a timeout');
  assert.ok(n, 'live now');
  assert.equal(n.released_by, 'feedback:useful');
  assert.equal(n.times_pursued, 1);
  assert.deepEqual(embedded, ['Gate needs a timeout']);
});

test('feedback: used/useful on a held neuron from an agent session or with no session id is refused and nothing is applied', async () => {
  init();
  const g = graph([{ name: 'Gate needs a timeout', namespace: HELD_NAMESPACE }]);
  const { route } = feedbackRoute(g);
  const agent = hookSession(id('f-agent'), '/srv/agent-home/job');
  for (const body of [{ neuron: 'Gate needs a timeout', verdict: 'used', session_id: agent }, { neuron: 'Gate needs a timeout', verdict: 'used' }]) {
    const r = await call(route, body);
    assert.equal(r.json.status, 'held');
    assert.equal(r.json.released, false);
  }
  const n = g.get('Gate needs a timeout', HELD_NAMESPACE);
  assert.ok(n, 'still held');
  assert.equal(n.times_pursued, 0, 'an agent does not reward what it wrote');
});

test('feedback: a negative verdict on a held neuron is applied by anyone and leaves it held', async () => {
  init();
  const g = graph([{ name: 'Gate needs a timeout', namespace: HELD_NAMESPACE }]);
  const r = await call(feedbackRoute(g).route, { neuron: 'Gate needs a timeout', verdict: 'irrelevant' });
  assert.equal(r.json.status, 'applied_directly');
  assert.equal(r.json.held, true);
  assert.equal(r.json.released, false);
  assert.equal(g.get('Gate needs a timeout', HELD_NAMESPACE).times_dismissed, 1);
});
