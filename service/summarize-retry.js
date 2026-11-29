// Retry for Dreamer's summarize model call when the connection fails (issue 36).
//
// A turn whose call fails on the connection (never on a 400 or any other API
// error) waits here and the SAME call is made again later: the prompt was built
// at the Stop and is held by the caller, so a retry never re-reads the
// transcript or the session. The turn's one caller is the one that waits, so a
// turn is processed at most once.
//
// The queue is in memory: a restart loses the turns waiting in it. Each waiting
// turn holds its prompt (a transcript excerpt of at most 6000 characters plus
// the flash lines) and the turn's assistant paragraphs, a few tens of KB at
// most, so a full queue is on the order of 1 MB.

import { LLMConnectionError } from './llm.js';

// Waits between attempts. With the first failure at 0, the retries land about
// 1, 5, 15 and 45 minutes later; a turn that fails all of them is given up.
export const SUMMARIZE_RETRY_DELAYS_MS = [1, 4, 10, 30].map(min => min * 60 * 1000);
// Turns that may wait at once. A turn that fails while the queue is full is dropped.
export const SUMMARIZE_RETRY_MAX_PENDING = 50;

const pending = new Set(); // keys of the turns waiting for a retry

// The timer is unref'd: a waiting turn never keeps the process alive.
const sleepUnref = ms => new Promise(resolve => { setTimeout(resolve, ms).unref(); });

/** True when a turn with this key is waiting for a retry. */
export function summarizeRetryPending(key) {
  return key != null && pending.has(key);
}

/** How many turns are waiting. */
export function summarizeRetryCount() {
  return pending.size;
}

/**
 * Run `call` (the summarize model call). When it throws LLMConnectionError the
 * turn is queued and `call` is run again after each delay. Any other outcome,
 * a reply or null, is returned as it is, and any other error is rethrown.
 *
 * `key` identifies the turn (null: the turn cannot be told from another, so it
 * is never treated as a duplicate). `who` names the session in the log lines.
 * Returns { result, attempts }; result is null when the turn was given up,
 * dropped because the queue was full, or already queued.
 */
export async function callWithConnectionRetry(call, {
  key = null, who, log,
  delays = SUMMARIZE_RETRY_DELAYS_MS, maxPending = SUMMARIZE_RETRY_MAX_PENDING, sleep = sleepUnref
}) {
  const slot = key ?? Symbol('turn');
  let queued = false;
  try {
    for (let attempt = 1; ; attempt++) {
      let result;
      try {
        result = await call();
      } catch (e) {
        if (!(e instanceof LLMConnectionError)) throw e;
        if (attempt > delays.length) {
          log('summarize', 'error', `summarize retry gave up: session ${who}, ${attempt} attempts all failed on the connection, turn not summarized`);
          return { result: null, attempts: attempt };
        }
        if (!queued) {
          if (pending.has(slot)) {
            log('summarize', 'warn', `summarize retry already queued: session ${who}, the same turn is waiting, this one is not queued`);
            return { result: null, attempts: attempt };
          }
          if (pending.size >= maxPending) {
            log('summarize', 'error', `summarize retry queue full: session ${who}, ${pending.size} turns pending, turn dropped after ${attempt} attempt, not summarized`);
            return { result: null, attempts: attempt };
          }
          pending.add(slot);
          queued = true;
        }
        const delay = delays[attempt - 1];
        log('summarize', 'warn', `summarize retry queued: session ${who}, attempt ${attempt} failed on the connection, next in ${Math.round(delay / 1000)}s (${pending.size} pending)`);
        await sleep(delay);
        continue;
      }
      if (attempt > 1) {
        if (result) log('summarize', 'info', `summarize retry succeeded: session ${who}, attempt ${attempt}`);
        else log('summarize', 'error', `summarize retry failed: session ${who}, attempt ${attempt} failed with an error that is not retried, turn not summarized`);
      }
      return { result, attempts: attempt };
    }
  } finally {
    if (queued) pending.delete(slot);
  }
}
