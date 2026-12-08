// agent-roster.js — ask an agent roster which sessions are automated agents
//
// Off unless configured. An agent roster is an HTTP endpoint YOU provide
// (Keeper config `agentRosters`, a list of URLs) that answers one question:
// which session ids currently belong to automated agents rather than to a
// person. Undertow does not care what runs behind it: a scheduler, a CI
// system, a script that starts agent sessions. A session id on a roster is an
// agent session as a matter of fact, not an inference from how it behaves.
// See docs/KEEPER.md, "Agent sessions".
//
// The contract
// ------------
// Request:   GET <url>   (no body, no headers added, 1.5 s timeout)
// Response:  200 with JSON, either
//              { "sessions": [ entry, ... ] }     or a bare array  [ entry, ... ]
//            where an entry is
//              { "session_id": "<id>",   required: the session id as the hooks send it
//                "name": "<label>",      optional: shown in logs and GET /undertow/keeper
//                "kind": "<kind>" }      optional: see agentRosterKinds below
// Every entry is an agent session. If the endpoint also lists sessions that are
// not agents, give each entry a `kind` and name the agent kinds in Keeper
// config `agentRosterKinds`: an entry whose kind is not listed there is then
// ignored (an entry with no kind always counts). With `agentRosterKinds` empty,
// the default, kind is not looked at.
// Anything else (no answer in time, a non-200 status, a body that is not this
// JSON) means "this roster did not answer".
//
// Also accepted, for endpoints written before this contract was fixed: the
// list under `contexts` instead of `sessions`, and `sessionId` instead of
// `session_id`.

const TIMEOUT_MS = 1500;
const CACHE_MS = 60_000;
const RETRY_MS = 5_000; // a refresh in which a roster did not answer is retried sooner

let cache = null; // { key, at, ids: Map<sessionId, label>, complete }
// The last answer each roster gave (key: kinds + url). When a refresh fails,
// its last good list still counts: a session a roster listed a minute ago is
// still an agent while the roster's endpoint restarts.
const lastGood = new Map();

function entriesOf(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.sessions)) return body.sessions;
  if (Array.isArray(body?.contexts)) return body.contexts;
  return null;
}

/**
 * The usable roster URLs in a config value: http(s) URL strings, in order.
 * `problem` says what was wrong when anything was dropped (or the value was
 * not a list at all), else null. Pure.
 */
export function validRosterUrls(value) {
  if (value === undefined || value === null) return { urls: [], problem: null };
  if (!Array.isArray(value)) return { urls: [], problem: `it must be a list of URLs, not ${typeof value === 'string' ? 'a single string' : `a ${typeof value}`}` };
  const urls = value.filter(u => {
    if (typeof u !== 'string' || !u.trim()) return false;
    try { return ['http:', 'https:'].includes(new URL(u.trim()).protocol); } catch { return false; }
  }).map(u => u.trim());
  const dropped = value.length - urls.length;
  return { urls, problem: dropped ? `${dropped} of its ${value.length} entr${value.length === 1 ? 'y is' : 'ies are'} not an http(s) URL` : null };
}

async function fetchRoster(url, kinds, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const entries = entriesOf(await res.json());
    if (!entries) return null;
    const ids = new Map();
    for (const e of entries) {
      const id = e?.session_id ?? e?.sessionId;
      if (typeof id !== 'string' || !id) continue;
      if (kinds.length && e.kind !== undefined && !kinds.includes(e.kind)) continue;
      ids.set(id, typeof e.name === 'string' && e.name ? e.name : 'roster');
    }
    return ids;
  } catch {
    return null; // down, slow or not JSON: this roster did not answer
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is this session on an agent roster? Never throws.
 *   { status: 'agent', label }  — the id is on a roster
 *   { status: 'not-listed' }    — every roster answered and none lists the id
 *   { status: 'unknown' }       — no usable roster URL, or one did not answer
 * `kinds`: see the contract above (empty = every entry counts).
 * The combined id set is cached for 60s (5s when a roster did not answer);
 * each roster gets 1.5s to answer. A roster that does not answer keeps
 * counting with its last good list, so 'unknown' is only for an id that list
 * does not have, or when there never was one.
 */
export async function lookupAgent(sessionId, { urls = [], kinds = [], fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const list = validRosterUrls(urls).urls;
  if (!list.length || typeof fetchImpl !== 'function') return { status: 'unknown' };
  const accepted = Array.isArray(kinds) ? kinds : [];
  const key = JSON.stringify([list, accepted]);
  if (!cache || cache.key !== key || now() - cache.at >= (cache.complete ? CACHE_MS : RETRY_MS)) {
    const results = await Promise.all(list.map(u => fetchRoster(u, accepted, fetchImpl)));
    const ids = new Map();
    list.forEach((u, i) => {
      const goodKey = JSON.stringify([accepted, u]);
      if (results[i]) lastGood.set(goodKey, results[i]);
      for (const [id, label] of results[i] || lastGood.get(goodKey) || []) ids.set(id, label);
    });
    cache = { key, at: now(), ids, complete: results.every(Boolean) };
  }
  if (cache.ids.has(sessionId)) return { status: 'agent', label: cache.ids.get(sessionId) };
  return { status: cache.complete ? 'not-listed' : 'unknown' };
}

/** Test hook: forget the cached roster (and, unless told to keep them, the last good lists). */
export function resetRosterCache({ keepLastGood = false } = {}) {
  cache = null;
  if (!keepLastGood) lastGood.clear();
}
