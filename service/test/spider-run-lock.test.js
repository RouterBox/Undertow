// Spider runs one at a time per namespace. A run asked for while one is in
// flight is skipped (not queued) and touches neither the graph nor the LLM.
//
// Everything is stubbed: no database, no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import spider from '../daemons/spider.js';
import { loadConfig } from '../daemons/loader.js';

// Spider reads its settings (enabled, and so on) from the shipped default config.
await loadConfig();

// A runCypher stub that counts calls and can hold its first call open, so a
// run stays in flight until the test lets it go.
function stubs({ hold = false } = {}) {
  let release;
  const gate = hold ? new Promise(r => { release = r; }) : null;
  const s = {
    cypher: 0,
    llm: 0,
    logs: [],
    release: () => release?.(),
    runCypher: async () => { s.cypher++; if (gate) await gate; return []; },
    callAnthropic: async () => { s.llm++; return null; },
    log: (source, level, msg) => { s.logs.push({ source, level, msg }); },
  };
  return s;
}

const args = (s, namespace = 'test-lock') =>
  ({ runCypher: s.runCypher, callAnthropic: s.callAnthropic, config: {}, log: s.log, namespace });

const tick = () => new Promise(r => setImmediate(r));

test('a run asked for while one is in flight is skipped without touching graph or LLM', async () => {
  const first = stubs({ hold: true });
  const p1 = spider.run(args(first));
  await tick();
  assert.ok(first.cypher > 0, 'the first run is in flight');

  const second = stubs();
  const r2 = await spider.run(args(second));
  assert.deepEqual(r2, { skipped: 'already running', processed: 0, created: 0, pruned: 0 });
  assert.equal(second.cypher, 0);
  assert.equal(second.llm, 0);
  assert.equal(second.logs.length, 1, 'one log line for the skip');
  assert.equal(second.logs[0].level, 'info');
  assert.match(second.logs[0].msg, /skipped/);

  first.release();
  const r1 = await p1;
  assert.equal(r1.skipped, undefined);

  const third = stubs();
  const r3 = await spider.run(args(third));
  assert.equal(r3.skipped, undefined, 'a new run proceeds once the first has finished');
  assert.ok(third.cypher > 0);
});

test('a full sweep and an incremental run do not overlap, either way round', async () => {
  const sweep = stubs({ hold: true });
  const p1 = spider.runFullSweep(args(sweep));
  await tick();
  const inc = stubs();
  const r = await spider.run(args(inc));
  assert.equal(r.skipped, 'already running');
  assert.equal(inc.cypher, 0);
  sweep.release();
  await p1;

  const inc2 = stubs({ hold: true });
  const p2 = spider.run(args(inc2));
  await tick();
  const sweep2 = stubs();
  const r2 = await spider.runFullSweep(args(sweep2));
  assert.deepEqual(r2, { skipped: 'already running', mode: 'full', neurons: 0, edgesCreated: 0 });
  assert.equal(sweep2.cypher, 0);
  assert.equal(sweep2.llm, 0);
  inc2.release();
  await p2;
});

test('namespaces are locked independently, and the live graph is its own', async () => {
  const a = stubs({ hold: true });
  const p1 = spider.run(args(a, 'test-lock-a'));
  await tick();

  const b = stubs();
  assert.equal((await spider.run(args(b, 'test-lock-b'))).skipped, undefined);
  const live = stubs();
  assert.equal((await spider.run(args(live, null))).skipped, undefined);
  assert.ok(b.cypher > 0 && live.cypher > 0);

  a.release();
  await p1;
});

test('a run that never settles stops blocking once its lock is stale', async (t) => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });

  const stuck = stubs({ hold: true });
  const p1 = spider.run(args(stuck, 'test-lock-stale'));
  await tick();

  now += 359 * 60 * 1000;
  const early = stubs();
  assert.equal((await spider.run(args(early, 'test-lock-stale'))).skipped, 'already running', 'still locked inside the limit');

  now += 2 * 60 * 1000; // past the 360-minute default
  const late = stubs({ hold: true });
  const p2 = spider.run(args(late, 'test-lock-stale'));
  await tick();
  assert.ok(late.cypher > 0, 'the new run proceeds');
  const takeover = late.logs.find(l => /taken over/.test(l.msg));
  assert.ok(takeover, 'the takeover is logged');
  assert.equal(takeover.level, 'warn');
  assert.match(takeover.msg, /NOT stopped/, 'says the earlier run may still be working');

  // The stuck run settling late must not release the lock its successor holds.
  stuck.release();
  await p1;
  const third = stubs();
  assert.equal((await spider.run(args(third, 'test-lock-stale'))).skipped, 'already running');

  late.release();
  await p2;
  const fourth = stubs();
  assert.equal((await spider.run(args(fourth, 'test-lock-stale'))).skipped, undefined);
});

test('a run that throws releases the lock', async () => {
  const s = stubs();
  let call = 0;
  // First query: one neuron to spider. Second: one candidate for it. Then the LLM fails.
  s.runCypher = async () => {
    call++;
    if (call === 1) return [{ name: 'a', flash: 'alpha', type: 'fact' }];
    if (call === 2) return [{ name: 'b', flash: 'beta', type: 'fact', overlap: 2 }];
    return [];
  };
  s.callAnthropic = async () => { throw new Error('llm down'); };
  await assert.rejects(spider.run(args(s)), /llm down/);

  const next = stubs();
  const r = await spider.run(args(next));
  assert.equal(r.skipped, undefined, 'the lock did not outlive the failed run');
  assert.ok(next.cypher > 0);
});
