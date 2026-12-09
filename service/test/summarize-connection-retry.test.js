// Dreamer's summarize call: a connection failure queues the turn and the same
// call is made again later (issue 36). Any other failure drops the turn as before.
// Uses stubbed runCypher / callAnthropic and a fake sleep, so no Neo4j, network
// or real timer is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { handleSummarize } from '../daemons/dreamer.js';
import * as llm from '../llm.js';

const DIR = mkdtempSync(join(tmpdir(), 'undertow-retry-'));
let transcripts = 0;
// A Claude Code JSONL transcript holding one turn.
function transcript(text) {
  const path = join(DIR, `t${++transcripts}.jsonl`);
  writeFileSync(path, [
    { type: 'user', message: { content: `question about ${text}` } },
    { type: 'assistant', message: { content: [{ type: 'text', text: `answer about ${text}` }] } }
  ].map(l => JSON.stringify(l)).join('\n'));
  return path;
}

const GOOD = {
  model: 'claude-sonnet-5-5',
  response: {
    stop_reason: 'end_turn',
    content: [{ text: JSON.stringify({
      insights: [{ name: 'Kettle descaling', node_type: 'insight', flash_summary: 'Descale the kettle monthly.', body: 'Limescale builds up in a month of daily use. Citric acid clears it in one boil.' }],
      updates: [], train_of_thought: ['kettles'],
      flash_results: [{ flash_text: 'kettle flash', status: 'dismissed' }]
    }) }]
  }
};
const CONN = 'connection failure';

// `responses` is consumed one per model call: a reply, CONN (the provider could
// not be reached) or null (any other failure, such as a 400). The stub keeps
// callLLM's contract: a connection failure is thrown only to a caller that asked
// for it, and is null to every other.
function harness(responses, { sessionId = 's1-abcdef', transcriptPath = transcript('kettles'), sleep, maxPending, wonderOn = false } = {}) {
  const calls = [];
  const logs = [];
  const writes = [];
  const embeds = [];
  const slept = [];
  const wonderRuns = [];
  const entry = {
    turn: Date.now(), flashes: ['kettle flash'], sourceNeurons: ['Kettle'],
    neuronDomains: { Kettle: true }, neuronDaemons: { Kettle: 'vector' }
  };
  const session = { activeTopics: ['newer topic'], pendingFlashes: [entry] };
  const deps = {
    req_body: { session_id: sessionId, transcript_path: transcriptPath },
    session,
    runCypher: async (query) => { if (/CREATE|SET/.test(query)) writes.push(query); return []; },
    callAnthropic: async (model, system, user, maxTokens, opts = {}) => {
      calls.push({ user, maxTokens });
      const r = responses.length ? responses.shift() : CONN;
      if (r === CONN) {
        if (opts.throwOnConnectionError) throw new llm.LLMConnectionError('Connection error.');
        return null;
      }
      return r;
    },
    embedNeuron: async (name) => { embeds.push(name); }, randomUUID: () => 'u',
    isDaemonEnabled: (name) => wonderOn && name === 'wonder', getDaemonConfig: () => ({}),
    wonder: { prepare: async () => { wonderRuns.push(1); } }, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message) => logs.push({ endpoint, level, message }),
    summarizeRetry: {
      sleep: sleep || (async (ms) => { slept.push(ms); }),
      ...(maxPending ? { maxPending } : {})
    }
  };
  const at = level => logs.filter(l => l.endpoint === 'summarize' && l.level === level).map(l => l.message);
  const retryLines = () => logs.map(l => l.message).filter(m => m.startsWith('summarize retry'));
  const insightWrites = () => writes.filter(q => /CREATE \(n:Neuron/.test(q) && /node_type: \$type/.test(q));
  return { deps, entry, session, calls, writes, embeds, slept, wonderRuns, at, retryLines, insightWrites };
}

// A sleep that holds every waiting turn until open() is called, and tells when
// a turn has reached it.
function gate() {
  let open, reached;
  const opened = new Promise(r => { open = r; });
  const waiting = new Promise(r => { reached = r; });
  return { sleep: () => { reached(); return opened; }, open, waiting };
}

test('connection failure then success: the turn is summarized once, with one set of writes', async () => {
  const h = harness([CONN, GOOD]);
  await handleSummarize(h.deps);
  assert.equal(h.calls.length, 2, 'the call is made again after the connection failure');
  assert.equal(h.calls[1].user, h.calls[0].user, 'the retry sends the prompt built at the Stop');
  assert.deepEqual(h.slept, [60 * 1000], 'the first retry waits a minute');
  assert.equal(h.insightWrites().length, 1, 'the insight is written once');
  assert.deepEqual(h.embeds, ['Kettle descaling']);
  assert.equal(h.entry.judged, true, 'the flash is judged against this turn');
  assert.equal(h.entry.judging, false);
  assert.deepEqual(h.retryLines(), [
    'summarize retry queued: session s1-abcde, attempt 1 failed on the connection, next in 60s (1 pending)',
    'summarize retry succeeded: session s1-abcde, attempt 2'
  ]);
  const { summarizeRetryCount } = await import('../summarize-retry.js');
  assert.equal(summarizeRetryCount(), 0, 'nothing is left waiting');
});

test('connection failure every time: gives up after the last attempt, loudly, with no writes', async () => {
  const h = harness([]);
  await handleSummarize(h.deps);
  assert.equal(h.calls.length, 5, 'the first call and four retries');
  const { SUMMARIZE_RETRY_DELAYS_MS, summarizeRetryCount } = await import('../summarize-retry.js');
  assert.deepEqual(SUMMARIZE_RETRY_DELAYS_MS, [1, 4, 10, 30].map(m => m * 60 * 1000));
  assert.deepEqual(h.slept, SUMMARIZE_RETRY_DELAYS_MS);
  assert.deepEqual(h.at('error'), ['summarize retry gave up: session s1-abcde, 5 attempts all failed on the connection, turn not summarized']);
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.embeds, []);
  assert.equal(h.entry.judged, undefined);
  assert.equal(h.entry.judging, false, 'the claim on the flash is released');
  assert.equal(summarizeRetryCount(), 0);
});

test('a failure that is not a connection failure (a 400) is not retried', async () => {
  const h = harness([null, GOOD]);
  await handleSummarize(h.deps);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.slept, []);
  assert.deepEqual(h.retryLines(), []);
  assert.equal(h.writes.length, 0);
  assert.equal(h.entry.judging, false);
});

test('a 400 on a retry ends the retries', async () => {
  const h = harness([CONN, null, GOOD]);
  await handleSummarize(h.deps);
  assert.equal(h.calls.length, 2);
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.at('error'), ['summarize retry failed: session s1-abcde, attempt 2 failed with an error that is not retried, turn not summarized']);
});

test('queue cap: a turn that fails while the queue is full is dropped loudly', async () => {
  const g = gate();
  const first = harness([CONN, GOOD], { sessionId: 'first-session', sleep: g.sleep, maxPending: 1 });
  const firstDone = handleSummarize(first.deps);
  await g.waiting;

  const over = harness([CONN, GOOD], { sessionId: 'over-session', transcriptPath: transcript('toasters'), maxPending: 1 });
  await handleSummarize(over.deps);
  assert.equal(over.calls.length, 1, 'the overflow turn is not retried');
  assert.deepEqual(over.at('error'), ['summarize retry queue full: session over-ses, 1 turns pending, turn dropped after 1 attempt, not summarized']);
  assert.equal(over.writes.length, 0);
  assert.equal(over.entry.judging, false);

  g.open();
  await firstDone;
  assert.equal(first.insightWrites().length, 1, 'the queued turn is still summarized');
});

test('the same turn arriving again while it waits is not called, queued or written twice', async () => {
  const g = gate();
  const path = transcript('teapots');
  const first = harness([CONN, GOOD], { transcriptPath: path, sleep: g.sleep });
  const firstDone = handleSummarize(first.deps);
  await g.waiting;
  assert.equal(first.entry.judging, true, 'the flash stays claimed while the turn waits');

  const again = harness([GOOD], { transcriptPath: path });
  await handleSummarize(again.deps);
  assert.equal(again.calls.length, 0, 'no model call for a turn that is already queued');
  assert.equal(again.writes.length, 0);
  assert.deepEqual(again.at('info'), ['summarize retry already queued: session s1-abcde, this Stop is the same turn, skipped']);

  g.open();
  await firstDone;
  assert.equal(first.calls.length, 2);
  assert.equal(first.insightWrites().length, 1);
});

test('a later turn of the session does not judge the flashes a waiting turn holds', async () => {
  const g = gate();
  const first = harness([CONN, GOOD], { sleep: g.sleep, transcriptPath: transcript('mugs') });
  const firstDone = handleSummarize(first.deps);
  await g.waiting;

  // The next Stop of the same session: same session object, a new turn.
  const next = harness([GOOD], { transcriptPath: transcript('saucers') });
  next.deps.session = first.session;
  await handleSummarize(next.deps);
  assert.equal(next.calls.length, 1);
  assert.match(next.calls[0].user, /Flashes that were injected this turn:\n\[none\]/);
  assert.equal(first.entry.judged, undefined, 'still waiting for its own turn');

  g.open();
  await firstDone;
  assert.equal(first.entry.judged, true);
  assert.match(first.calls[1].user, /kettle flash/);
});

test('a retried turn puts its topics behind newer ones and does not trigger Wonder', async () => {
  const late = harness([CONN, GOOD], { wonderOn: true });
  await handleSummarize(late.deps);
  assert.deepEqual(late.session.activeTopics, ['newer topic', 'kettles']);
  assert.equal(late.wonderRuns.length, 0);

  const onTime = harness([GOOD], { wonderOn: true, transcriptPath: transcript('spoons') });
  await handleSummarize(onTime.deps);
  assert.deepEqual(onTime.session.activeTopics, ['kettles', 'newer topic']);
  assert.equal(onTime.wonderRuns.length, 1);
});

test('callWithConnectionRetry: the default sleep is a real timer; another kind of error is rethrown', async () => {
  const { callWithConnectionRetry } = await import('../summarize-retry.js');
  let n = 0;
  // The default timer is unref'd (a waiting turn must not keep the process
  // alive), so this test holds the event loop open itself while it waits.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const out = await callWithConnectionRetry(async () => {
      if (++n === 1) throw new llm.LLMConnectionError('Connection error.');
      return 'reply';
    }, { who: 's', log: () => {}, delays: [5] });
    assert.deepEqual(out, { result: 'reply', attempts: 2 });
  } finally {
    clearInterval(keepAlive);
  }
  await assert.rejects(
    callWithConnectionRetry(async () => { throw new Error('boom'); }, { who: 's', log: () => {}, delays: [5] }),
    /boom/
  );
});
