// An orphan (a spidered neuron with no edge) is retried, but each retry that
// still finds nothing doubles its wait, up to a cap. The database is stubbed:
// this drives a real Spider run and reads what it writes back on each neuron.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import spider, { orphanRetryDays, ORPHAN_RETRY_DAYS, ORPHAN_RETRY_MAX_DAYS } from '../daemons/spider.js';
import { loadConfig, getConfig } from '../daemons/loader.js';

await loadConfig();
getConfig().daemons.spider = { enabled: true, precomputeGDS: false };

test('the wait doubles with each fruitless retry and stops at the cap', () => {
  assert.equal(orphanRetryDays(0), ORPHAN_RETRY_DAYS);
  assert.equal(orphanRetryDays(1), ORPHAN_RETRY_DAYS * 2);
  assert.equal(orphanRetryDays(2), ORPHAN_RETRY_DAYS * 4);
  assert.equal(orphanRetryDays(3), ORPHAN_RETRY_DAYS * 8);
  assert.equal(orphanRetryDays(10), ORPHAN_RETRY_MAX_DAYS);
  assert.equal(orphanRetryDays(5000), ORPHAN_RETRY_MAX_DAYS);
  assert.equal(orphanRetryDays(undefined), ORPHAN_RETRY_DAYS);
});

test('a run records the retry count and the next wait on each neuron it passes over', async () => {
  const picked = [
    { name: 'new', flash: 'a', type: 'fact', spidered: false, retries: 0 },
    { name: 'first-retry', flash: 'b', type: 'fact', spidered: true, retries: 0 },
    { name: 'fourth-retry', flash: 'c', type: 'fact', spidered: true, retries: { low: 3, high: 0 } }, // a driver integer
    { name: 'long-orphan', flash: 'd', type: 'fact', spidered: true, retries: 40 },
  ];
  const marks = {};
  let selection = null;
  const runCypher = async (q, p) => {
    if (/LIMIT 20/.test(q)) { selection = q; return picked; }
    if (/SET n\.spidered = true/.test(q)) { marks[p.name] = { q, retries: p.retries, retryDays: p.retryDays }; }
    return [];
  };
  await spider.run({ runCypher, callAnthropic: async () => null, config: {}, log: () => {}, namespace: 'test-orphan-backoff' });

  assert.match(selection, /duration\(\{days: coalesce\(n\.spider_retry_days, \$retryDays\)\}\)/, 'selection waits each orphan its own time');
  assert.match(marks['new'].q, /n\.spider_retries = \$retries, n\.spider_retry_days = \$retryDays/);
  assert.deepEqual([marks['new'].retries, marks['new'].retryDays], [0, 7], 'a first pass is not a retry');
  assert.deepEqual([marks['first-retry'].retries, marks['first-retry'].retryDays], [1, 14]);
  assert.deepEqual([marks['fourth-retry'].retries, marks['fourth-retry'].retryDays], [4, 112]);
  assert.deepEqual([marks['long-orphan'].retries, marks['long-orphan'].retryDays], [41, ORPHAN_RETRY_MAX_DAYS], 'the wait is capped');
});

// One orphan on its second retry, with one candidate to judge. `fail` picks what goes wrong.
async function retryPass(fail) {
  let mark = null;
  const runCypher = async (q, p) => {
    if (/LIMIT 20/.test(q)) return [{ name: 'orphan', flash: 'a', type: 'fact', spidered: true, retries: 1 }];
    if (/LIMIT 5/.test(q)) {
      if (fail === 'query') throw new Error('database unavailable');
      return [{ name: 'other', flash: 'b', type: 'fact', overlap: 2 }];
    }
    if (/SET n\.spidered = true/.test(q)) mark = { retries: p.retries, retryDays: p.retryDays };
    return [];
  };
  const callAnthropic = async () => {
    if (fail === 'model') return null;
    if (fail === 'parse') return { response: { content: [{ text: '{ "connections": [ not json }' }] } };
    if (fail === 'no-json') return { response: { content: [{ text: 'I could not decide.' }] } };
    return { response: { content: [{ text: '{ "connections": [] }' }] } };
  };
  await spider.run({ runCypher, callAnthropic, config: {}, log: () => {}, namespace: 'test-orphan-backoff' });
  return mark;
}

test('a completed retry that finds no edge lengthens the wait', async () => {
  assert.deepEqual(await retryPass(null), { retries: 2, retryDays: 28 });
});

test('a retry that fails is not counted: the wait stays as it was', async () => {
  for (const fail of ['query', 'model', 'parse', 'no-json']) {
    assert.deepEqual(await retryPass(fail), { retries: 1, retryDays: 14 }, fail);
  }
});
