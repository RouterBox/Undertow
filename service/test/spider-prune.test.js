// Spider's prune phase is opt-in through spider.pruneUnusedNeurons only. The
// earlier switch, spider.pruneEnabled, must not be able to turn it on: configs
// written while that key was a harmless no-op still carry it as true.
//
// The gating tests stub the database. The criteria test runs the real statement
// against a real Neo4j in a throwaway namespace, and is skipped when none is
// reachable (set UNDERTOW_TEST_NEO4J_URI and _PASS to run it).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import neo4j from 'neo4j-driver';

import spider from '../daemons/spider.js';
import { loadConfig, getConfig } from '../daemons/loader.js';
import { HELD_NAMESPACE } from '../held.js';

await loadConfig();

// Replace Spider's settings for one test. GDS is off so a run is phase 1 and 2 only.
function configure(settings) {
  getConfig().daemons.spider = { enabled: true, precomputeGDS: false, ...settings };
}

const WRITES_RE = /DETACH DELETE|\bDELETE\b|superseded = true|pruned_at/;

// Any statement that looks for prune candidates gets a neuron to act on, so a
// prune phase that runs at all shows up as a removal.
function stubs({ pruneRows = [{ name: 'victim', score: 1, connectionCount: 0 }] } = {}) {
  const s = {
    queries: [],
    logs: [],
    runCypher: async (q, p) => {
      s.queries.push({ q, p });
      return /T3_archive/.test(q) ? pruneRows : [];
    },
    callAnthropic: async () => null,
    log: (source, level, msg) => { s.logs.push({ source, level, msg }); },
  };
  s.removals = () => s.queries.filter(c => WRITES_RE.test(c.q) || /T3_archive/.test(c.q));
  return s;
}

const run = (s, namespace = 'test-prune') =>
  spider.run({ runCypher: s.runCypher, callAnthropic: s.callAnthropic, config: {}, log: s.log, namespace });

test('a config that still has pruneEnabled: true removes nothing, and says so once', async () => {
  configure({ pruneEnabled: true, pruneThreshold: 5, pruneMinAge: 30 });

  const first = stubs();
  const r = await run(first);
  assert.equal(r.pruned, 0);
  assert.deepEqual(first.removals(), [], 'no statement deletes or archives a neuron');
  const warned = first.logs.filter(l => /pruneEnabled/.test(l.msg));
  assert.equal(warned.length, 1);
  assert.equal(warned[0].level, 'warn');
  assert.match(warned[0].msg, /ignored/);
  assert.match(warned[0].msg, /spider\.pruneUnusedNeurons/);

  const second = stubs();
  await run(second);
  assert.deepEqual(second.removals(), []);
  assert.equal(second.logs.filter(l => /pruneEnabled/.test(l.msg)).length, 0, 'the notice is logged once per process');
});

test('pruneUnusedNeurons absent, false or not exactly true removes nothing', async () => {
  for (const value of [undefined, false, 'true', 1, null]) {
    configure(value === undefined ? {} : { pruneUnusedNeurons: value });
    const s = stubs();
    const r = await run(s);
    assert.equal(r.pruned, 0);
    assert.deepEqual(s.removals(), [], `pruneUnusedNeurons: ${JSON.stringify(value)}`);
  }
});

test('pruneUnusedNeurons: true archives in one statement and reports the count', async () => {
  configure({ pruneUnusedNeurons: true });
  const s = stubs({ pruneRows: [{ name: 'stale-a', score: 2 }, { name: 'stale-b', score: 3 }] });
  const r = await run(s, 'test-prune');
  assert.equal(r.pruned, 2);

  const removals = s.removals();
  assert.equal(removals.length, 1);
  const { q, p } = removals[0];
  assert.doesNotMatch(q, /DELETE/, 'a pruned neuron is archived, never deleted');
  assert.match(q, /n\.superseded IS NULL/);
  assert.match(q, /n\.tier = 'T3_archive'/);
  assert.match(q, /n\.base_score < \$threshold/);
  assert.match(q, /n\.times_pursued = 0/);
  assert.match(q, /n\.times_surfaced >= \$minSurfaced/);
  assert.match(q, /n\.times_dismissed >= \$minDismissed/);
  assert.match(q, /n\.created_at < datetime\(\) - duration\(\{days: \$minAge\}\)/);
  assert.match(q, /\(n\.last_shown_at IS NULL OR n\.last_shown_at < datetime\(\) - duration\(\{milliseconds: \$unjudgedKeepMs\}\)\)/, 'a neuron shown while its verdict may still come is left alone');
  assert.equal(p.unjudgedKeepMs, 24 * 3600 * 1000, 'the wait for a verdict is as long as Impulse keeps an unjudged showing, not pruneMinAge');
  assert.match(q, /NOT \(\)-\[:SYNAPSE\]->\(n\)/);
  assert.match(q, /NOT \(n\)-\[:SUPERSEDES\]->\(\)/);
  assert.equal(p.ns, 'test-prune');
  assert.deepEqual(
    { threshold: p.threshold, minAge: p.minAge, minSurfaced: p.minSurfaced, minDismissed: p.minDismissed },
    { threshold: 5, minAge: 30, minSurfaced: 5, minDismissed: 3 },
    'defaults apply when the config names no thresholds');
  assert.match(p.suffix, /^ \(pruned \d{4}-\d{2}-\d{2} \d{2}:\d{2}\)$/);

  assert.ok(s.logs.some(l => l.msg === 'pruning: 2 neurons archived'), 'the run logs its count');
});

test('a run with nothing to prune still logs its count', async () => {
  configure({ pruneUnusedNeurons: true });
  const s = stubs({ pruneRows: [] });
  assert.equal((await run(s)).pruned, 0);
  assert.ok(s.logs.some(l => l.msg === 'pruning: 0 neurons archived'));
});

test('the held namespace is never pruned', async () => {
  configure({ pruneUnusedNeurons: true });
  const s = stubs();
  const r = await run(s, HELD_NAMESPACE);
  assert.equal(r.pruned, 0);
  assert.deepEqual(s.removals(), []);
});

// --- against a real database ---

// A test database of its own: never the NEO4J_* the service uses, which may be a live graph.
const PASS = process.env.UNDERTOW_TEST_NEO4J_URI && process.env.UNDERTOW_TEST_NEO4J_PASS;
const ns = `test-prune-${randomUUID().slice(0, 8)}`;
let driver;

async function connect() {
  if (!PASS) return null;
  const d = neo4j.driver(process.env.UNDERTOW_TEST_NEO4J_URI,
    neo4j.auth.basic(process.env.UNDERTOW_TEST_NEO4J_USER || 'neo4j', PASS), { connectionTimeout: 3000 });
  try {
    await d.executeQuery('RETURN 1');
    return d;
  } catch {
    await d.close();
    return null;
  }
}

after(async () => {
  if (!driver) return;
  await driver.executeQuery('MATCH (n:Neuron {namespace: $ns}) DETACH DELETE n', { ns });
  await driver.close();
});

test('only a neuron that meets every criterion is archived, and it is kept', async (t) => {
  driver = await connect();
  if (!driver) return t.skip('no Neo4j reachable (set UNDERTOW_TEST_NEO4J_URI and _PASS to run)');
  const runCypher = async (q, p = {}) => (await driver.executeQuery(q, p)).records.map(r => r.toObject());

  // Every neuron starts as one that qualifies; each "keep" then breaks one criterion.
  const qualifies = `namespace: $ns, tier: 'T3_archive', base_score: 2, times_pursued: 0, times_surfaced: 6, times_dismissed: 3,
    created_at: datetime() - duration({days: 60}), last_surfaced: datetime() - duration({days: 60})`;
  await runCypher(`
    CREATE (:Neuron {name: $ns + '-prune-me', flash_summary: 'kept content', ${qualifies}})
    CREATE (young:Neuron {name: $ns + '-keep-young', ${qualifies}})
    CREATE (pursued:Neuron {name: $ns + '-keep-pursued', ${qualifies}})
    CREATE (fewShown:Neuron {name: $ns + '-keep-few-shown', ${qualifies}})
    CREATE (notDismissed:Neuron {name: $ns + '-keep-not-dismissed', ${qualifies}})
    CREATE (score:Neuron {name: $ns + '-keep-score', ${qualifies}})
    CREATE (tier:Neuron {name: $ns + '-keep-tier', ${qualifies}})
    CREATE (refreshed:Neuron {name: $ns + '-keep-refreshed', ${qualifies}})
    CREATE (uncounted:Neuron {name: $ns + '-keep-uncounted', ${qualifies}})
    CREATE (justShown:Neuron {name: $ns + '-keep-just-shown', ${qualifies}})
    CREATE (shownLongAgo:Neuron {name: $ns + '-prune-me-too', flash_summary: 'kept content', ${qualifies}})
    CREATE (linkedTo:Neuron {name: $ns + '-keep-linked-to', ${qualifies}})
    CREATE (current:Neuron {name: $ns + '-keep-current-version', ${qualifies}})
    CREATE (other:Neuron {name: $ns + '-keep-other', namespace: $ns, tier: 'T2_working', base_score: 50, created_at: datetime()})
    CREATE (old:Neuron {name: $ns + '-keep-old-version', namespace: $ns, superseded: true, created_at: datetime()})
    CREATE (other)-[:SYNAPSE {weight: 0.5}]->(linkedTo)
    CREATE (current)-[:SUPERSEDES]->(old)
    SET young.created_at = datetime() - duration({days: 5}),
        pursued.times_pursued = 1,
        fewShown.times_surfaced = 2,
        notDismissed.times_dismissed = 0,
        score.base_score = 40,
        tier.tier = 'T2_working',
        refreshed.last_surfaced = datetime() - duration({days: 1}),
        uncounted.times_surfaced = null,
        justShown.last_shown_at = datetime() - duration({hours: 1}),
        shownLongAgo.last_shown_at = datetime() - duration({days: 2})
  `, { ns });

  configure({ pruneUnusedNeurons: true });
  const logs = [];
  const r = await spider.run({ runCypher, callAnthropic: async () => null, config: {}, log: (s, l, m) => logs.push(m), namespace: ns });
  assert.equal(r.pruned, 2, logs.join('\n'));

  const rows = await runCypher(
    'MATCH (n:Neuron {namespace: $ns}) RETURN n.name AS name, n.superseded AS superseded, n.pruned_at AS prunedAt, n.flash_summary AS flash', { ns });
  assert.equal(rows.length, 15, 'nothing was deleted');
  const pruned = rows.filter(x => x.prunedAt !== null);
  assert.equal(pruned.length, 2);
  const archived = [pruned.find(x => x.name.startsWith(`${ns}-prune-me (pruned `))];
  assert.ok(archived[0], 'renamed, so its name is free again');
  assert.ok(pruned.some(x => x.name.startsWith(`${ns}-prune-me-too (pruned `)), 'shown two days ago: no verdict can still come');
  assert.equal(archived[0].superseded, true, 'in the state every recall path leaves out');
  assert.equal(archived[0].flash, 'kept content');
  const live = rows.filter(x => x.superseded === null).map(x => x.name).sort();
  assert.equal(live.length, 12);
  assert.ok(live.every(n => n.includes('-keep-')));
});
