// operator-turn.js — would this turn have been an operator turn? (shadow mode: logs only)
//
// On a deployment where a person speaks to their agents through a launcher's
// message tower, their words arrive inside agent sessions, and every such turn
// is an agent turn (see docs/KEEPER.md, "Operator turns: shadow detection").
// This module answers, per turn, whether the turn carried a message the tower
// itself marks as the operator's. It changes nothing: nothing reads its answer
// but the log and the counters.
//
// The rule. A turn is an operator turn only when both hold:
//   (a) the tower's transcript has a line with role "user" in the session's own
//       channel (the name the roster gave the session), and
//   (b) the same message, by seq AND by time, was delivered in this turn's own
//       tool results (an inbox batch {"name": <channel>, "messages": [...]}).
// The tower says who spoke; the transcript says which turn heard it. Text in a
// tool result cannot pass (a) by itself, and a tower line nobody was handed
// cannot pass (b), so an agent quoting the operator to another agent is not an
// operator turn for the second agent. Seq numbers are not unique across
// towers, so a seq whose time differs from the tower's line is a collision.
// A line in the shared room counts only when it names the agent (the tower's
// mentions list, or the text opens with the agent's name); otherwise the turn
// is logged as lobby-unaddressed, never as an operator turn. Each message is
// credited once: a later turn that shows it again is an agent turn.
//
// A second shadow rule, "typed turn", is logged in the same line for sessions
// whose directory is listed in typedTurnCwdPatterns: the turn would be a typed
// operator turn when the Keeper did not habituate its prompt for any reason and
// the Stop did not come from inside a subagent. It reads nothing.
//
// Never logged: message or prompt text. The tower is only ever read (GET /transcript).

import { open } from 'fs/promises';

const TIMEOUT_MS = 1500;
// How much of the end of a transcript is read, in steps: a turn nearly always
// starts within the first; a long-lived session's transcript can be far larger
// than the last, and decoding all of it would hold up every other request.
export const TAIL_STEPS = [2 * 1024 * 1024, 16 * 1024 * 1024, 64 * 1024 * 1024];
const MAX_ENTRIES = 20000;  // transcript lines read back from the end looking for the turn's start
const MAX_ITEMS = 50;       // delivered messages judged per turn
const MAX_CREDITED = 5000;  // messages remembered as already credited

const DEFAULTS = { enabled: false, towerUrl: '', lobbyChannel: 'lobby', personalTerms: [] };

// Messages already credited to a turn (key: channel, where, seq, time). In
// memory only: after a restart a message shown again could be credited again.
const credited = new Set();

const zero = () => ({ turns: 0, operator: 0, lobbyUnaddressed: 0, agent: 0, personalYes: 0, towerFailures: 0, byReason: {}, typed: 0, notTyped: 0, operatorAndTyped: 0, noDelivery: 0, logged: 0 });
let counters = zero();

/** Counters since the last restart (GET /undertow/keeper). */
export function operatorShadowCounters() {
  return { ...counters, byReason: { ...counters.byReason } };
}

/** Test hook: forget credited messages and zero the counters. */
export function resetOperatorShadow() {
  credited.clear();
  counters = zero();
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A name or term as a whole word: not inside a longer word or a hyphenated name.
const wordRe = (s, lead = false) => new RegExp(`${lead ? '^\\s*@?' : '(?<![\\w-])'}${escapeRe(s)}(?![\\w-])`, 'i');

// The inbox batches printed in a tool result: {"name": "...", "messages": [...]}.
// Only unescaped JSON counts; a batch quoted inside another JSON string does not.
function batchesIn(text) {
  const out = [];
  const head = /\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*"messages"\s*:\s*\[/g;
  let m;
  while ((m = head.exec(text))) {
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = m.index; i < text.length; i++) {
      const ch = text[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') { if (--depth === 0) { end = i; break; } }
    }
    if (end < 0) continue; // cut off before it closed
    try {
      const obj = JSON.parse(text.slice(m.index, end + 1));
      if (typeof obj.name === 'string' && Array.isArray(obj.messages)) out.push(obj);
    } catch { /* not JSON after all */ }
    head.lastIndex = end;
  }
  return out;
}

/**
 * The current turn of a Claude Code JSONL transcript, read back from the end:
 * its start (the latest prompt line, which carries turnOrigin) and the
 * messages delivered to `channel` in its tool results.
 * A prompt line stamped after `stopAt` (ms; when the Stop hook arrived) opens a
 * later turn, already begun by the time the file was read: it and everything
 * after it are left out.
 * Returns { origin, startedAt, items: [{ seq, at, where: 'own' | 'lobby' }] },
 * or null when no turn start is found.
 */
export function turnDeliveries(raw, channel, stopAt = null) {
  const text = String(raw || '');
  const items = [];
  const seen = new Set();
  let end = text.length;
  for (let n = 0; end > 0 && n < MAX_ENTRIES; n++) {
    const nl = text.lastIndexOf('\n', end - 1);
    const line = text.slice(nl + 1, end);
    end = nl;
    if (!line.includes('"user"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || entry.type !== 'user' || entry.isSidechain) continue;
    const content = entry.message?.content;
    const results = Array.isArray(content) ? content.filter(b => b?.type === 'tool_result') : [];
    if (!results.length) {
      if (typeof entry.turnOrigin !== 'string' || entry.isCompactSummary) continue;
      if (stopAt !== null && Date.parse(entry.timestamp) > stopAt) { items.length = 0; seen.clear(); continue; }
      return { origin: entry.turnOrigin, startedAt: typeof entry.timestamp === 'string' ? entry.timestamp : null, items: items.reverse() };
    }
    for (const b of results) {
      const body = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map(x => x?.text || '').join('\n') : '';
      if (!body.includes('"messages"')) continue;
      for (const batch of batchesIn(body)) {
        if (batch.name !== channel) continue;
        for (const it of batch.messages) {
          if (!it || !Number.isSafeInteger(it.seq) || it.seq <= 0 || typeof it.at !== 'string') continue;
          // A room delivery carries who posted it and the room; an own-channel one carries neither.
          const where = it.room !== undefined || it.from !== undefined ? 'lobby' : 'own';
          const key = `${where}|${it.seq}|${it.at}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({ seq: it.seq, at: it.at, where });
        }
      }
    }
  }
  return null;
}

/**
 * The last `bytes` of a file as text, from the first whole line in them.
 * { raw, whole }: whole is true when that is the entire file.
 */
export async function readTail(path, bytes) {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const text = buf.toString('utf8');
    if (len === size) return { raw: text, whole: true };
    const cut = text.indexOf('\n');
    return { raw: cut === -1 ? '' : text.slice(cut + 1), whole: false };
  } finally {
    await fh.close();
  }
}

/**
 * The tower's transcript lines for one channel between two seqs (inclusive).
 * Never throws: { lines: Map<seq, line> } or { error: reason code }.
 */
export async function towerLines(towerUrl, context, minSeq, maxSeq, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const url = `${String(towerUrl).replace(/\/+$/, '')}/transcript?context=${encodeURIComponent(context)}&since=${minSeq - 1}&before=${maxSeq + 1}&limit=1000`;
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!res.ok) return { error: 'tower-status' };
    let body;
    try { body = await res.json(); } catch { return { error: ctrl.signal.aborted ? 'tower-timeout' : 'tower-junk' }; }
    if (!Array.isArray(body?.lines)) return { error: 'tower-junk' };
    const lines = new Map();
    for (const l of body.lines) {
      // A tower that ignores the context filter must not vouch for another channel's line.
      if (l && Number.isSafeInteger(l.seq) && (l.context === undefined || l.context === context)) lines.set(l.seq, l);
    }
    return { lines };
  } catch {
    return { error: ctrl.signal.aborted ? 'tower-timeout' : 'tower-unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

// How a room line names the agent: the tower's mentions list, the text opening
// with the name, the name somewhere in the text, or not at all. Only the first
// two address the agent.
function namedHow(line, channel) {
  if (Array.isArray(line.mentions) && line.mentions.some(n => String(n).toLowerCase() === channel.toLowerCase())) return 'mention';
  const text = typeof line.text === 'string' ? line.text : '';
  if (wordRe(channel, true).test(text)) return 'leading';
  if (wordRe(channel).test(text)) return 'inline';
  return 'none';
}

// Agent reasons, most telling first: the turn's reason is the first one any of its messages has.
const AGENT_REASONS = ['already-credited', 'not-operator', 'seq-collision', 'no-tower-line', 'tower-timeout', 'tower-unreachable', 'tower-status', 'tower-junk'];

/**
 * Judge one turn. Never throws. Returns the record that is logged:
 *   { decision: 'operator' | 'lobby-unaddressed' | 'agent', reason, origin, turnStartedAt,
 *     items: [{ seq, at, where, result, input?, named? }], personal?, towerMs? }
 */
export async function judgeTurn({ raw, channel, stopAt = null, config = {}, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, now = Date.now }) {
  const cfg = { ...DEFAULTS, ...config };
  const turn = turnDeliveries(raw, channel, stopAt);
  if (!turn) return { decision: 'agent', reason: 'no-turn-start', items: [] };
  const base = { origin: turn.origin, turnStartedAt: turn.startedAt };
  const items = turn.items.slice(0, MAX_ITEMS);
  if (!items.length) return { decision: 'agent', reason: 'no-delivery', ...base, items: [] };

  const t0 = now();
  const ask = async (where, context) => {
    const mine = items.filter(i => i.where === where);
    if (!mine.length) return null;
    const seqs = mine.map(i => i.seq);
    return towerLines(cfg.towerUrl, context, Math.min(...seqs), Math.max(...seqs), { fetchImpl, timeoutMs });
  };
  const [own, lobby] = await Promise.all([ask('own', channel), ask('lobby', cfg.lobbyChannel)]);
  const towerMs = now() - t0;

  const terms = (Array.isArray(cfg.personalTerms) ? cfg.personalTerms : []).filter(t => typeof t === 'string' && t.trim());
  let personal = 'unknown';
  for (const it of items) {
    const answer = it.where === 'own' ? own : lobby;
    if (answer.error) { it.result = answer.error; continue; }
    const line = answer.lines.get(it.seq);
    if (!line) { it.result = 'no-tower-line'; continue; }
    if (line.at !== it.at) { it.result = 'seq-collision'; continue; }
    if (line.role !== 'user') { it.result = 'not-operator'; continue; }
    it.input = line.voice === true ? 'voice' : line.voice === false ? 'typed' : 'unknown';
    if (it.where === 'lobby') {
      it.named = namedHow(line, channel);
      if (it.named !== 'mention' && it.named !== 'leading') { it.result = 'lobby-unaddressed'; continue; }
    }
    const key = `${channel}|${it.where}|${it.seq}|${it.at}`;
    if (credited.has(key)) { it.result = 'already-credited'; continue; }
    credited.add(key);
    if (credited.size > MAX_CREDITED) credited.delete(credited.values().next().value);
    it.result = it.where === 'own' ? 'own-channel' : 'lobby-named';
    if (terms.some(t => wordRe(t.trim()).test(typeof line.text === 'string' ? line.text : ''))) personal = 'yes';
  }

  const results = items.map(i => i.result);
  const operator = results.find(r => r === 'own-channel' || r === 'lobby-named');
  if (operator) return { decision: 'operator', reason: operator, ...base, items, personal, towerMs };
  if (results.includes('lobby-unaddressed')) return { decision: 'lobby-unaddressed', reason: 'lobby-unaddressed', ...base, items, towerMs };
  return { decision: 'agent', reason: AGENT_REASONS.find(r => results.includes(r)) || 'no-delivery', ...base, items, towerMs };
}

/**
 * The "typed turn" rule. `habituation` is the Keeper's reason for the turn's
 * prompt (null: a normal prompt); any reason, also one added later, means the
 * prompt was not typed. A hook event from inside a subagent never counts.
 */
export function typedTurn(habituation, agentId) {
  if (agentId) return { decision: 'not-typed', reason: 'subagent' };
  if (habituation) return { decision: 'not-typed', reason: `habituated-${String(habituation).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'other'}` };
  return { decision: 'typed', reason: 'normal-prompt' };
}

/**
 * Shadow entry, called at Stop and not awaited. `shadow` is what
 * keeper.operatorTurnShadow() returned: null when the feature is off or the
 * session is neither an agent session nor in a typed-turn directory (nothing
 * happens: no read, no call, no log), else { config, agent, channel, typedCwd }.
 * Every turn is counted. A line is logged only for a turn that had a delivery
 * (a message in the turn's tool results, whatever was decided about it) or
 * that carries a typed-turn decision; the rest are counted under noDelivery.
 * Never throws.
 */
export async function shadowOperatorTurn({ shadow, sessionId, transcriptPath, stopAt = null, habituation = null, agentId = null, log = () => {}, fetchImpl, timeoutMs, readFileImpl = readTail, tailSteps = TAIL_STEPS }) {
  if (!shadow) return null;
  let record;
  try {
    const towerUrl = typeof shadow.config?.towerUrl === 'string' ? shadow.config.towerUrl.trim() : '';
    if (shadow.agent === false) record = { decision: 'none', reason: 'not-agent-session', items: [] };
    else if (!towerUrl) record = { decision: 'agent', reason: 'no-tower-url', items: [] };
    else if (!shadow.channel) record = { decision: 'agent', reason: 'no-channel', items: [] };
    else if (!transcriptPath) record = { decision: 'agent', reason: 'no-transcript', items: [] };
    else {
      let raw = null;
      try {
        // Read back from the end, further only while the turn's start is not in what was read.
        for (const bytes of tailSteps) {
          const got = await readFileImpl(transcriptPath, bytes);
          raw = typeof got === 'string' ? got : got.raw;
          if (typeof got === 'string' || got.whole || turnDeliveries(raw, shadow.channel, stopAt)) break;
        }
      } catch { raw = null; /* unreadable */ }
      record = raw === null
        ? { decision: 'agent', reason: 'no-transcript', items: [] }
        : await judgeTurn({ raw, channel: shadow.channel, stopAt, config: { ...shadow.config, towerUrl }, ...(fetchImpl ? { fetchImpl } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
    }
  } catch {
    record = { decision: 'agent', reason: 'shadow-error', items: [] };
  }
  const session = String(sessionId || 'default').slice(0, 8);
  record = { session, channel: shadow.channel || null, habituation: habituation || 'none', ...record };
  if (shadow.typedCwd) {
    record.typed = typedTurn(habituation, agentId);
    if (record.typed.decision === 'typed') { counters.typed++; if (record.decision === 'operator') counters.operatorAndTyped++; } else counters.notTyped++;
  }

  counters.turns++;
  if (record.decision === 'operator') counters.operator++;
  else if (record.decision === 'lobby-unaddressed') counters.lobbyUnaddressed++;
  else if (record.decision === 'agent') counters.agent++;
  if (record.personal === 'yes') counters.personalYes++;
  if (/^tower-/.test(record.reason) || record.items.some(i => /^tower-/.test(i.result))) counters.towerFailures++;
  counters.byReason[record.reason] = (counters.byReason[record.reason] || 0) + 1;

  if (!record.items.length) counters.noDelivery++;
  if (!record.items.length && !record.typed) return record;
  counters.logged++;
  try { await log('operator-turn', 'info', `shadow: ${record.decision} (${record.reason})${record.typed ? `, ${record.typed.decision} (${record.typed.reason})` : ''}, session ${session}`, { shadow: record }); } catch { /* a log failure is not the turn's problem */ }
  return record;
}
