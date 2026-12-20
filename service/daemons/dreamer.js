// dreamer.js — Dreamer daemon (turn processing, session start, rehydration)
// Extracted from server.js — no behavior changes

import { resolveModel } from '../llm.js';
import { createHash } from 'crypto';
import { callWithConnectionRetry, summarizeRetryPending } from '../summarize-retry.js';
import { nsPredicate, livePredicate } from '../namespaces.js';
import { supersedeNeuron } from '../supersede.js';
import { stripUndertowInjections } from '../strip-injections.js';
import { coerceNodeType } from './gobble.js';
import { verdictToOutcome, flagNeuronForReview, applyVerdictToNeuron } from './curated.js';
import { mapCwdToProject } from './impulse.js';
import { gateRun } from '../downstream-gate.js';
import { recordPursuitDay } from '../pursuit-day.js';
import { HELD_NAMESPACE, durableKind, nodeTypeForKind, countHeld, heldUpdateName, packConnections } from '../held.js';
import { tokenize } from './lexical.js';
import { readTail, TAIL_STEPS } from '../transcript-tail.js';
import { turnKey as repeatKey, repeatOfEmptyTurn, noteTurn, DEFAULT_REPEAT_TURN_HOURS } from '../repeat-turn.js';


const SUMMARIZE_SYSTEM_PROMPT = `You are Undertow's turn summarizer. Review what happened and extract ONLY what matters for long-term memory.

CRITICAL RULES:
- Most turns produce ZERO neurons. That is correct and expected.
- Only create a neuron if you can write a meaningful body with 2-5 sentences of real content.
- NEVER create neurons for: tool usage, git operations, file reads, hook events, status confirmations, conversation flow ("user agreed", "agent proceeded"), or anything that is just "X happened".
- A neuron is a KNOWLEDGE UNIT — a fact, concept, decision, or insight with substance.

TRAIN OF THOUGHT:
- Use CONCEPTUAL topic names, not action labels.
- BAD: "Git commit pushed", "PostToolUse hook fired", "Tool result confirmation"
- GOOD: "YourProject auth architecture", "Neo4j scaling strategy", "Daemon plugin design"
- If the turn was routine (debugging, file edits, small fixes), return an EMPTY train.

ALREADY IN MEMORY:
- The injected flashes listed with the turn are memories you already hold. The agent read them, so its reply may repeat them or reason from them.
- Never create an insight that restates, summarizes or lightly extends an injected flash. Saying a known thing again in new words is not new knowledge.
- If the turn corrects an injected flash or adds a real new fact to it, return that under "updates" for that neuron, not as a new insight. existing_name must be the neuron's exact name, taken from the list of existing neurons given with the flashes.
- If no such list is given, or you cannot tell which listed neuron the flash came from, do not guess a name: return the corrected knowledge as a new insight that also says what was wrong.
- An insight is new only if it would still be worth keeping after you remove everything the flashes already say.

PURSUIT DETECTION:
- "pursued" = the agent's response clearly referenced, built on, or asked about the flash content
- "dismissed" = the agent ignored the flash entirely
- If the agent used information from the flash without quoting it, that's still "pursued"

CONNECTIONS:
- A connection links a new insight to a neuron that already exists. The only neurons you know exist are the ones in the list of existing neurons given with the flashes.
- target_name must be that neuron's exact name. If you cannot give an exact name, leave connections empty. Never invent a name.
- Most insights have no connections. That is correct.

Return JSON:
{
  "insights": [
    {"name": "2-5 word label", "node_type": "fact|concept|decision|insight", "tier": "T2_working", "flash_summary": "one sentence <100 chars", "body": "2-5 sentences of real content", "event_date": "YYYY-MM-DD only when the remembered event has a clear date; omit otherwise", "connections": [{"target_name": "exact name of an existing neuron", "edge_type": "causal|temporal|elaborates|contradicts|contains|prerequisite|associative", "weight": 0.5, "context": "a few words on why they are linked"}]}
  ],
  "updates": [
    {"existing_name": "neuron to update", "flash_summary": "new summary", "body": "new body", "reason": "what changed", "event_date": "YYYY-MM-DD optional"}
  ],
  "train_of_thought": ["conceptual topic 1", "conceptual topic 2"],
  "flash_results": [
    {"flash_text": "...", "status": "pursued" | "dismissed"}
  ]
}

Empty arrays are the right answer most of the time. Zero insights, empty train, zero updates = a routine turn correctly assessed.`;

// The summarizer for an agent session (Keeper: sessionKind 'agent'). Same train
// of thought and pursuit detection; a much narrower rule for what may be kept,
// no updates to existing neurons, no connections, and no actor names.
const AGENT_SUMMARIZE_SYSTEM_PROMPT = `You are Undertow's turn summarizer for an AUTOMATED AGENT session: no person is typing, an agent is working through tasks. Almost nothing from such a session belongs in long-term memory.

WHAT MAY BE KEPT - only knowledge that will still be true and useful a month from now, of exactly three kinds:
- "lesson": a root cause, or a way something fails, and how to recognise or avoid it.
- "procedure": how to do something that will need doing again, with the steps or the command.
- "decision": a design or policy choice together with its reason.

NEVER KEEP:
- The state of work: pull requests, branches, commits, merges, deploys, restarts, queues, to-do lists, who is waiting on whom, what comes next.
- A review verdict on one commit or one pull request.
- Forecasts, plans, intentions, or anything that is only true "today", "now", "currently" or "pending".
- Counts and measurements that will be different next week, unless they are the evidence inside a lesson.
- Tool usage, git operations, file reads, hook events, status confirmations, conversation flow, or anything that is just "X happened".
- Private content the agent read: anything that quotes or restates the content of a message, text/SMS, e-mail, calendar item, voicemail or notification, and personal details of a third person taken from one (names with contact details, addresses, account, case or incident numbers). A lesson learned while handling such content may be kept only if it can be stated without any of it.
If you are not sure it will still be true in a month, do not keep it. Most turns produce ZERO insights. That is correct and expected.

ATTRIBUTION:
- Do not say who did, said, found or decided something: no agent names, no "the user", no "the operator". State the knowledge itself. The system records which session wrote it.

QUALITY:
- Only create an insight if you can write a meaningful body with 2-5 sentences of real content.

TRAIN OF THOUGHT:
- Use CONCEPTUAL topic names, not action labels.
- If the turn was routine (debugging, file edits, small fixes), return an EMPTY train.

ALREADY IN MEMORY:
- The injected flashes listed with the turn are memories you already hold. The agent read them, so its reply may repeat them or reason from them.
- Never create an insight that restates, summarizes or lightly extends an injected flash. Saying a known thing again in new words is not new knowledge.
- An insight is new only if it would still be worth keeping after you remove everything the flashes already say. A correction to a flash counts: state the corrected knowledge and what was wrong.

PURSUIT DETECTION:
- "pursued" = the agent's response clearly referenced, built on, or asked about the flash content
- "dismissed" = the agent ignored the flash entirely
- If the agent used information from the flash without quoting it, that's still "pursued"

Return JSON:
{
  "insights": [
    {"name": "2-5 word label", "kind": "lesson|procedure|decision", "flash_summary": "one sentence <100 chars", "body": "2-5 sentences of real content", "event_date": "YYYY-MM-DD only when the remembered event has a clear date; omit otherwise"}
  ],
  "train_of_thought": ["conceptual topic 1", "conceptual topic 2"],
  "flash_results": [
    {"flash_text": "...", "status": "pursued" | "dismissed"}
  ]
}

Empty arrays are the right answer most of the time.`;

const SESSION_START_SYSTEM_PROMPT = `You are Undertow. A new session is starting. Given the working directory and the T1 index neurons from the memory graph, select the most relevant memories for this session context.

Return a concise context block (max 300 tokens) formatted as:
Undertow context:
- [memory 1]
- [memory 2]
...

Only include memories that are likely relevant to the working directory or recent activity. Skip generic/stale memories.`;

// Ouroboros guard (2026-09-02): lives in ../strip-injections.js so historical
// ingestion shares it — see that module for why.

// --- Transcript excerpt for the pursuit judge ---

const EXCERPT_MAX_CHARS = 6000;
const EXCERPT_PROMPT_MAX_CHARS = 1000;
const EXCERPT_START_SHARE = 0.25;

// Read the current turn out of a Claude Code JSONL transcript: everything since
// the last prompt. Returns { prompt, reply, origin } where reply holds one item
// per assistant text block ({ text }) or tool call ({ tool }), injected flash
// blocks stripped, and origin is the turnOrigin Claude Code stamps on that
// prompt line ('human', 'scheduled', 'task_notification', ...; null when absent),
// at is when the turn began, in epoch milliseconds (null when unknown), and
// atExact says whether at is the time of that same prompt line (see below).
// Returns null when the text is not JSONL or holds no messages.
//
// What starts a turn: a user line with text that is not harness text. Harness
// text (system reminders and the like) is isMeta and carries no turnOrigin. A
// scheduled wakeup's prompt is isMeta too, but it carries a turnOrigin, and it
// starts a turn like any other prompt: skipping it left the replies of every
// turn since the last typed prompt in the current one.
//
// When the turn began (at) is a narrower question, because some user lines land
// in the middle of a turn: a task notification, a local command (/mcp, /model
// and the like, which run in the client and start no turn) and its output,
// the mark left by an interrupt. Each resets the prompt and reply here as it
// always has, but it may not be where the turn began, so at stays at the last
// line that certainly was a prompt (MID_TURN_LINE says which lines are not)
// and atExact is false.
// A local command's line opens with <command-name> and carries no turnOrigin,
// and the command's output follows it at once as a <local-command-stdout> (or
// -stderr) line; it is never sent to the model. A slash command that IS a
// prompt (a custom command or a skill) carries turnOrigin 'human' where the
// client writes one, and is then a certain turn start. In a transcript without
// turnOrigin the two lines can look alike, so a <command-name> line without one
// is decided by the line after it: local command output makes it mid-turn;
// anything else (the reply, or nothing yet) makes it a certain turn start.
//
// Known limits, both on the side of judging too much rather than too little:
//  - When the last prompt-like line is a task notification, it cannot be told
//    whether it arrived in the middle of a turn or started one (an idle session
//    woken by a finished background task). It is read as mid-turn. For a turn
//    it did start, the turn's start is then taken to be the prompt before it,
//    so an entry still open from that earlier turn is judged against this
//    turn's reply instead of being closed with no verdict (only within the
//    10-minute limit; see handleSummarize).
//  - The excerpt for the judge still starts at the last of these lines, so the
//    part of a turn before a mid-turn line is not in it.
const MID_TURN_LINE = /^(?:\[Request interrupted|<local-command-stdout>|<local-command-stderr>)/;
const LOCAL_COMMAND_OUTPUT = /^<local-command-(?:stdout|stderr)>/;
const COMMAND_LINE = /^<command-name>/;

function parseTurn(raw) {
  let prompt = null;
  let reply = [];
  let origin = null;
  let at = null;
  let atExact = false;
  // A <command-name> line with no turnOrigin, until the next line says whether
  // it was a local command (see above): its time, or null when it has none.
  let command;
  const settle = (localOutput) => {
    if (command !== undefined && !localOutput) { at = command; atExact = true; }
    command = undefined;
  };
  for (const line of String(raw || '').split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    // Only real conversation lines; other envelopes can carry a message too.
    if (!entry || (entry.type !== 'user' && entry.type !== 'assistant')) continue;
    if (entry.isSidechain || entry.isCompactSummary) continue;
    const hasOrigin = typeof entry.turnOrigin === 'string';
    if (entry.isMeta && !(entry.type === 'user' && hasOrigin)) continue;
    const content = entry.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    if (entry.type === 'user') {
      // A user line holding only tool_result blocks is not a prompt.
      const text = stripUndertowInjections(blocks.filter(b => b?.type === 'text').map(b => b.text || '').join('\n')).trim();
      if (text) {
        settle(LOCAL_COMMAND_OUTPUT.test(text));
        prompt = text; reply = []; origin = hasOrigin ? entry.turnOrigin : null;
        const ms = Date.parse(entry.timestamp);
        if (!hasOrigin && COMMAND_LINE.test(text)) {
          command = Number.isFinite(ms) ? ms : null;
          atExact = false;
          continue;
        }
        atExact = hasOrigin ? entry.turnOrigin !== 'task_notification' : !MID_TURN_LINE.test(text);
        if (atExact) at = Number.isFinite(ms) ? ms : null;
      }
      continue;
    }
    settle(false);
    for (const b of blocks) {
      if (b?.type === 'text') {
        const text = stripUndertowInjections(b.text || '').trim();
        if (text) reply.push({ text });
      } else if (b?.type === 'tool_use') {
        const input = (JSON.stringify(b.input ?? {}) || '').replace(/\s+/g, ' ').substring(0, 120);
        reply.push({ tool: `${b.name}: ${input}` });
      }
    }
  }
  settle(false);
  if (prompt === null && reply.length === 0) return null;
  return { prompt, reply, origin, at, atExact };
}

// When the current turn began: { at, exact } as parseTurn gives them; at is
// null when the transcript does not say.
function turnStartedAt(raw) {
  const turn = parseTurn(raw);
  return turn && turn.prompt !== null ? { at: turn.at, exact: turn.atExact } : { at: null, exact: false };
}

// The end of a transcript, far enough back to hold the current turn: read in
// steps (transcript-tail.js readTail) and stop at the first that holds the turn's
// prompt. A long-lived session's transcript runs to over a hundred megabytes,
// and reading and parsing all of it at every Stop holds up every other request.
// When no step holds the prompt, the last and largest tail is returned.
async function readTurnText(path, { steps = TAIL_STEPS, readTailImpl = readTail } = {}) {
  let raw = '';
  for (const bytes of steps) {
    const got = await readTailImpl(path, bytes);
    raw = got.raw;
    if (got.whole || parseTurn(raw)?.prompt != null) break;
  }
  return raw;
}

// Build the judge's excerpt from a Claude Code JSONL transcript: the prompt, the
// assistant's text, and one compact line per tool call. The raw tail of the file
// is envelope lines (attachments, api-request records, session metadata), so
// slicing it shows the judge none of the reply.
// Returns null when the text is not JSONL or holds no messages (caller falls back).
function buildTranscriptExcerpt(raw, maxChars = EXCERPT_MAX_CHARS) {
  const turn = parseTurn(raw);
  if (!turn) return null;
  const head = turn.prompt === null ? '' : `User: ${turn.prompt.substring(0, EXCERPT_PROMPT_MAX_CHARS)}\n`;
  const body = turn.reply.map(r => (r.text !== undefined ? `Assistant: ${r.text}` : `[tool] ${r.tool}`)).join('\n');
  const room = Math.max(0, maxChars - head.length);
  if (body.length <= room) return head + body;
  // When it must be cut, most of the room goes to the END of the reply: that is
  // where the answer is. The START is kept too (a quarter of the room): a flash
  // is injected with the prompt, so the reply often takes it up in its opening
  // lines, and a long run of tool calls would otherwise push that out of the
  // judge's sight. The size of the excerpt does not change.
  const mark = '\n[... middle of the turn left out ...]\n';
  const startRoom = Math.floor(room * EXCERPT_START_SHARE);
  const endRoom = room - startRoom - mark.length;
  if (endRoom <= 0) return head + body.slice(-room);
  return head + body.slice(0, startRoom) + mark + body.slice(-endRoom);
}

// The assistant's own words in the current turn, as paragraphs (split on blank
// lines). Tool calls and the user prompt are left out. [] when unknown.
function assistantParagraphs(raw) {
  const turn = parseTurn(raw);
  return turn ? paragraphsOf(turn) : [];
}

function paragraphsOf(turn) {
  return turn.reply
    .filter(r => r.text !== undefined)
    .flatMap(r => r.text.split(/\n\s*\n/))
    .map(p => p.trim())
    .filter(Boolean);
}

// The paragraphs the restatement check may use: only on a turn no person
// started (a scheduled wakeup, a task notification). A person's turn that answers
// by quoting a flashed memory overlaps the neuron too, and that is real use,
// so it gets [] and the check never runs. A
// transcript with no turnOrigin also gets []: when unsure, keep the pursuit.
function restatementParagraphs(raw) {
  const turn = parseTurn(raw);
  if (!turn || !turn.origin || turn.origin === 'human') return [];
  return paragraphsOf(turn);
}

// --- Summarize handler (Stop hook) ---

// The judge is asked to echo each flash in flash_text, and sometimes trims or
// re-punctuates it. Two texts are the same flash when they are equal after
// normalising case, whitespace and edge punctuation, or when one contains the
// other and the shorter is long enough to be unambiguous.
const normFlash = (t) => String(t ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/^[\s~"'`*-]+|[\s"'`.!*]+$/g, '');
function sameFlash(a, b) {
  const x = normFlash(a);
  const y = normFlash(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 20 && long.includes(short);
}

// The summarize prompt asks for "connections" without spelling out an element
// shape, so the model picks one: an object with target_name (or target / name),
// or just the neuron's name as a string. Returns the target name, or null.
function connectionTarget(conn) {
  const t = typeof conn === 'string' ? conn : (conn?.target_name ?? conn?.target ?? conn?.name);
  return typeof t === 'string' && t.trim() ? t.trim() : null;
}

// The model sometimes returns an insight with a field missing. A missing
// parameter makes the write throw, so the insight is checked first: no name, or
// neither a summary nor a body, and there is nothing to write; a missing summary
// is taken from the first sentence of the body. Returns the insight to write, or
// null (and says why in the log, without quoting the insight).
function usableInsight(insight, log) {
  const name = typeof insight?.name === 'string' ? insight.name.trim() : '';
  if (!name) {
    log('summarize', 'warn', 'insight not written: it has no name');
    return null;
  }
  const body = typeof insight.body === 'string' ? insight.body : '';
  let flash = typeof insight.flash_summary === 'string' ? insight.flash_summary.trim() : '';
  if (!flash) {
    flash = firstSentence(body);
    if (!flash) {
      log('summarize', 'warn', 'insight not written: it has neither a summary nor a body');
      return null;
    }
    log('summarize', 'info', 'insight had no summary: taken from the first sentence of its body');
  }
  return { ...insight, name, body, flash_summary: flash };
}

// First sentence of a text, on one line, at most 100 characters.
// A '.', '!' or '?' followed by a space ends the sentence, except where it does
// not end one: after a list marker ("1." or "a." opening the text) or a
// common abbreviation ("Dr.", "e.g."). Without that a body opening with one
// gave a summary of "1.", "Dr." or "e.g.". A leading bullet is dropped.
const NOT_SENTENCE_END = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'vs', 'cf', 'etc', 'e.g', 'i.e', 'approx', 'fig']);

function firstSentence(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().replace(/^(?:[-*•]\s+)+/, '');
  if (!t) return '';
  let s = t;
  for (const m of t.matchAll(/[.!?](?=\s|$)/g)) {
    const before = t.slice(0, m.index);
    const word = before.split(' ').pop().toLowerCase();
    const listMarker = !before.includes(' ') && /^(?:\d+|[a-z])$/.test(word);
    if (m[0] === '.' && (listMarker || NOT_SENTENCE_END.has(word))) continue;
    s = t.slice(0, m.index + 1);
    break;
  }
  return s.length > 100 ? `${s.slice(0, 97).trimEnd()}...` : s;
}

// Echo check (issue 38). A held insight is often the model restating a neuron
// Undertow injected into the same session a minute before. Before a held write,
// the insight is compared on content with the neurons injected into the session
// in the last ECHO_WINDOW_MS. Lexical only, so it works when embeddings do not:
// the share of distinct content words (lexical.js tokenize, over name + summary
// + body) the two have in common, out of the smaller set (overlap coefficient).
// An echo restates its source with some words changed, so it shares a large
// part of its words with it but rarely most of them; a genuinely new insight
// on the same subject shares far fewer. The threshold is set low, near the
// bottom of the echo range, rather than at a strict majority (0.5), which
// lets loosely reworded echoes through; new insights stay well below it. At
// least ECHO_MIN_SHARED words in common so two short texts cannot match on a
// handful of words.
const ECHO_WINDOW_MS = 10 * 60 * 1000;
const ECHO_THRESHOLD = 0.4;
const ECHO_MIN_SHARED = 5;

function contentWords(n) {
  return new Set(tokenize(`${n?.name || ''} ${n?.flash_summary || ''} ${n?.body || ''}`));
}

// The neuron the insight restates, with its score, or null.
function echoOf(insight, neurons) {
  const a = contentWords(insight);
  let best = null;
  for (const n of neurons) {
    const b = contentWords(n);
    if (!a.size || !b.size) continue;
    let shared = 0;
    for (const w of a) if (b.has(w)) shared++;
    const score = shared / Math.min(a.size, b.size);
    if (shared >= ECHO_MIN_SHARED && score >= ECHO_THRESHOLD && (!best || score > best.score)) best = { neuron: n, score };
  }
  return best;
}

// Neurons injected into this session in the last ECHO_WINDOW_MS, read with their
// content. session.pendingFlashes is Impulse's record of each injection (judged
// or not). On a failed read the check is skipped: an insight is never lost to it.
// `at` is the time of the turn's Stop: a summary that arrives late (a retried
// model call) is still checked against what was injected around its own turn.
async function recentlyInjected(session, runCypher, ns, log, at) {
  const since = at - ECHO_WINDOW_MS;
  const names = [...new Set((session.pendingFlashes || [])
    .filter(f => f.turn >= since)
    .flatMap(f => f.flashNeurons || f.sourceNeurons || []))];
  if (!names.length) return [];
  try {
    return await runCypher(
      `MATCH (n:Neuron) WHERE n.name IN $names AND ${livePredicate('n')}
       RETURN n.name AS name, n.uid AS uid, n.flash_summary AS flash_summary, n.body AS body`,
      { names, ns }
    ) || [];
  } catch (e) {
    log('summarize', 'warn', `echo check skipped: injected neurons could not be read: ${e.message}`);
    return [];
  }
}

// Restatement check. The judge counts a
// turn that only restates an injected flash as pursuit, and pursuit rewards the
// neuron, so a scheduled session that repeats a flash back keeps it on top. Before
// an inferred pursuit is applied, the neuron is compared with each paragraph of
// the assistant's own text in the turn using the held-insight echo check (echoOf,
// ECHO_THRESHOLD): a paragraph that echoes the neuron means the pursuit is a
// restatement, and it is withheld (neutral: neither pursued nor dismissed).
// Only on a turn no person started (restatementParagraphs).
//
// The echo check alone scores against the smaller word set, which is right for
// two memories but wrong here: a short paragraph that ACTS on a memory ("waited
// for the second click before loading") shares most of its own few words with
// the neuron and scored as a restatement. A restatement says the memory again,
// so the paragraph must also hold most of the neuron's name and one-line summary:
// at least RESTATEMENT_SUMMARY_SHARE of their distinct content words. (The
// share was set on invented fixtures, not on labelled turns.) A neuron with no
// words in its name and summary is checked by the echo alone.
// Returns the best { neuron, score } match, or null.
const RESTATEMENT_SUMMARY_SHARE = 0.6;

function restatementOf(neuron, paragraphs) {
  const summary = new Set(tokenize(`${neuron?.name || ''} ${neuron?.flash_summary || ''}`));
  let best = null;
  for (const p of paragraphs) {
    const hit = echoOf({ body: p }, [neuron]);
    if (!hit) continue;
    if (summary.size) {
      const words = new Set(tokenize(p));
      let shared = 0;
      for (const w of summary) if (words.has(w)) shared++;
      if (shared / summary.size < RESTATEMENT_SUMMARY_SHARE) continue;
    }
    if (!best || hit.score > best.score) best = hit;
  }
  return best;
}

// The neurons among `names` that the assistant's text restates: Map name ->
// { neuron, score }. On a failed read the check is skipped (logged), so a pursuit
// is never lost to it.
async function restatedNeurons(names, paragraphs, runCypher, ns, log) {
  const out = new Map();
  if (!names.length || !paragraphs.length) return out;
  let rows;
  try {
    rows = await runCypher(
      `MATCH (n:Neuron) WHERE n.name IN $names AND ${nsPredicate('n')}
       RETURN n.name AS name, n.uid AS uid, n.flash_summary AS flash_summary, n.body AS body`,
      { names, ns }
    ) || [];
  } catch (e) {
    log('summarize', 'warn', `restatement check skipped: pursued neurons could not be read: ${e.message}`);
    return out;
  }
  for (const n of rows) {
    const hit = restatementOf(n, paragraphs);
    if (hit) out.set(n.name, hit);
  }
  return out;
}

// Output limit for the summarize call, and for the single retry after a reply
// that was cut off at it (stop_reason max_tokens).
const SUMMARIZE_MAX_TOKENS = 2000;
const SUMMARIZE_RETRY_MAX_TOKENS = 4000;

// What may be logged about a failed JSON.parse: the error's name and where it
// failed. The engine's message can quote the text it was parsing, so nothing
// else of the message is used. The position is read only from the very end of
// the message, where the engine writes it, never from inside a quoted excerpt.
function parseErrorShape(e) {
  const given = String(e?.name ?? '');
  const name = /^[A-Za-z]{1,40}$/.test(given) ? given : 'Error';
  const at = String(e?.message ?? '').match(/ at position (\d+)(?: \(line \d+ column \d+\))?$/);
  return `${name} at position ${at ? at[1] : 'unknown'}`;
}

// For a turn whose model call is retried later: which version of each listed
// neuron was live when the call first failed, as Map name -> uid. A
// supersession puts a new neuron, with a new uid, under the name, so the uid
// says which version it is. Read from the database and later compared with
// the database (versionChanged), so no clock is involved. On a failed read the
// map is empty, and no update of the retried turn can be shown to be safe.
async function liveVersions({ runCypher, names, ns, log }) {
  const versions = new Map();
  if (!names.length) return versions;
  try {
    const rows = await runCypher(
      `MATCH (n:Neuron) WHERE n.name IN $names AND ${nsPredicate('n')} AND n.superseded IS NULL
       RETURN n.name AS name, n.uid AS uid`,
      { names, ns }
    );
    for (const r of rows || []) versions.set(r.name, r.uid ?? null);
  } catch (e) {
    log('summarize', 'warn', `versions of the listed neurons could not be read for the retry: ${e.message}`);
  }
  return versions;
}

// True when the live neuron `name` is not the version recorded in `versions`:
// it has another uid, no version of it was recorded, or it cannot be read now.
// False when it is the same version, and when no live neuron has the name
// (nothing would be overwritten; the update is then handled as unresolved).
async function versionChanged({ runCypher, name, ns, versions, log }) {
  try {
    const rows = await runCypher(
      `MATCH (n:Neuron {name: $name})
       WHERE ${nsPredicate('n')} AND n.superseded IS NULL
       RETURN n.uid AS uid LIMIT 1`,
      { name, ns }
    );
    if (!rows?.length) return false;
    return !versions.has(name) || versions.get(name) !== (rows[0].uid ?? null);
  } catch (e) {
    log('summarize', 'warn', `could not check whether a neuron changed since the turn: ${e.message}`);
    return true;
  }
}

// Which flash entries a Stop judges (see handleSummarize).
const TURN_START_SLACK_MS = 5 * 1000;
const UNDATED_TURN_WINDOW_MS = 10 * 60 * 1000;
// At most this many neuron names are listed for the summarizer, each at most
// this long.
const MAX_FLASH_NEURON_NAMES = 40;
const MAX_LISTED_NAME_CHARS = 120;
// Corrections kept as new insights that a session remembers, to recognise the
// same correction when it comes back (see the updates block in handleSummarize).
const MAX_KEPT_CORRECTIONS = 20;

// A neuron name that can be put on one line of the prompt and copied back
// exactly.
function listableName(n) {
  return typeof n === 'string' && n.length > 0 && n.length <= MAX_LISTED_NAME_CHARS
    && n === n.trim() && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(n);
}

async function handleSummarize({ req_body, session, runCypher, callAnthropic, embedNeuron, randomUUID, isDaemonEnabled, getDaemonConfig, wonder, spider, janitor, prowler, log, skipWonder = false, agentSession = false, holdUnknown = false, rosterUnanswered = false, summarizeRetry = {} }) {
  const { session_id, transcript_path, cwd } = req_body;
  const stopAt = Date.now();

  // Namespace isolation: writes and reinforcement stay inside the session's
  // declared namespace (null = live graph).
  const ns = req_body.namespace ?? session.namespace ?? null;
  if (ns) session.namespace = ns;

  // New neurons carry the session's project. Impulse sets it on a query; a
  // session whose prompts never reached Impulse still has a cwd here.
  if (cwd && !session.currentProject) session.currentProject = mapCwdToProject(cwd);
  const project = session.currentProject || 'general';

  // Read transcript if available
  let transcript = '';
  let paragraphs = [];
  let startedAt = null;
  let startExact = false;
  // Identity of this turn for the connection-failure retry (summarize-retry.js):
  // the session and the excerpt. Null when no transcript was read, since two
  // such turns cannot be told apart.
  let turnKey = null;
  // The turn (prompt and reply) as one key (repeat-turn.js); null when there is none to compare.
  let repeatId = null;
  if (transcript_path) {
    try {
      const raw = await readTurnText(transcript_path);
      repeatId = repeatKey(parseTurn(raw));
      transcript = buildTranscriptExcerpt(raw) ?? stripUndertowInjections(raw).slice(-2000);
      paragraphs = restatementParagraphs(raw);
      ({ at: startedAt, exact: startExact } = turnStartedAt(raw));
      turnKey = createHash('sha1').update(`${session_id}\n${transcript}`).digest('hex');
    } catch {
      transcript = '[transcript unavailable]';
    }
  }
  const who = String(session_id || 'default').slice(0, 8);

  // The same turn is already waiting for a retry of its model call: that one
  // will summarize it. A second summary of it here would be the turn done twice.
  if (summarizeRetryPending(turnKey)) {
    log('summarize', 'info', `summarize retry already queued: session ${who}, this Stop is the same turn, skipped`);
    return;
  }

  // The flash entries to judge at this Stop: the ones injected in this turn. An
  // entry is judged at one Stop only: once judged it stays in pendingFlashes
  // (explicit feedback still looks it up) but is not sent or counted again.
  //
  // An entry belongs to the turn when it was injected at or after the turn's
  // prompt (the time on the prompt line of the transcript; Impulse records the
  // injection a moment before or after that line is written, hence the slack).
  // An open entry from before the prompt is left over from an earlier turn: one
  // that was interrupted, or whose model call or reply failed. This turn's reply
  // says nothing about it, so it is closed with no verdict, neither pursued nor
  // dismissed, rather than judged against the wrong reply. Explicit feedback on
  // its neurons still applies.
  // When the transcript gives no prompt time (no transcript, or not JSONL), the
  // turn cannot be told apart: every open entry of the last 10 minutes is judged,
  // as before.
  // When the last prompt-like line may have landed in the middle of the turn (a
  // task notification, local command output, an interrupt mark), the time used
  // is that of the last certain prompt before it, so the turn's own entry is
  // not mistaken for a left-over one. That prompt may be the start of an
  // earlier turn, so the 10-minute limit applies as well; an entry that fails
  // only that limit is left open, as before.
  const open = session.pendingFlashes.filter(f => !f.judged && !f.judging);
  let evaluated;
  if (startedAt === null) {
    evaluated = open.filter(f => Date.now() - f.turn < UNDATED_TURN_WINDOW_MS);
  } else {
    const sinceStart = open.filter(f => f.turn >= startedAt - TURN_START_SLACK_MS);
    evaluated = startExact ? sinceStart : sinceStart.filter(f => Date.now() - f.turn < UNDATED_TURN_WINDOW_MS);
    const leftOver = open.filter(f => !sinceStart.includes(f));
    for (const entry of leftOver) entry.judged = true;
    if (leftOver.length) {
      log('summarize', 'info', `${leftOver.length} flash entr${leftOver.length === 1 ? 'y' : 'ies'} left over from an earlier turn: closed with no verdict`);
    }
  }
  // The flashes as the session saw them, each once. An entry holds one row per
  // neuron, so a flash drawn from three neurons is three rows with the same
  // text; the judge is shown the text once. Its verdict is still applied to
  // every row of the entry that carries that text (neuronsFor, below).
  const recentFlashes = [...new Set(evaluated.flatMap(f => f.flashes))];
  // The names of the neurons behind those flashes. An update is applied by exact
  // neuron name, and most flash lines do not carry one, so the summarizer is
  // given the names, but only of neurons that were shown: an entry that records
  // the neuron of each flash (flashNeurons). An entry without that record holds
  // only the candidates its flashes were written from, most of which never
  // reached the session; a name picked from such a list could supersede a
  // similar-sounding neuron that was right, so those names are not listed and,
  // with no list, the prompt has the summarizer return a new insight instead.
  // A name that could not be listed and copied back exactly (very long, or with
  // a line break or other control character in it) is left out too.
  // Not for an agent session, which makes no updates.
  const flashNeuronNames = agentSession ? [] : [...new Set(evaluated
    .filter(f => Array.isArray(f.flashNeurons))
    .flatMap(f => f.flashNeurons)
    .filter(listableName))].slice(0, MAX_FLASH_NEURON_NAMES);

  // What every Stop starts once the turn has been dealt with. `retried` is true
  // when the turn's model call was made again later (issue 36).
  const startDownstream = (retried = false) => {
    // Opus daemon: prepare flashes for next turn using full transcript context
    // (live graph only — skip for namespaced sessions). Not after a retried turn:
    // the pre-warm is for the prompt that follows this Stop, and that moment has passed.
    if (!ns && !skipWonder && !retried && isDaemonEnabled('wonder')) {
      log('summarize', 'info', 'triggering wonder daemon');
      wonder.prepare({
        session, transcriptPath: transcript_path, cwd, sessionId: session_id,
        runCypher, callAnthropic, log
      }).catch(e => {
        log('wonder', 'error', `wonder prepare failed: ${e.message}`);
      });
    }

    // Run downstream daemons. Stop fires after every turn, so each is gated:
    // one run at a time per namespace, and a pause between runs.
    const spiderConfig = getDaemonConfig('spider');
    if (isDaemonEnabled('spider') && spiderConfig.schedule === 'session-end') {
      const gated = gateRun(`spider:${ns ?? ''}`, (spiderConfig.minIntervalSeconds ?? 300) * 1000, () => {
        log('summarize', 'info', 'triggering spider daemon');
        return spider.run({ runCypher, callAnthropic, config: spiderConfig, log, namespace: ns });
      });
      gated.promise?.catch(e => {
        log('spider', 'error', `spider failed during summarize: ${e.message}`);
      });
    }

    // Janitor daemon — clean up garbage neurons
    if (isDaemonEnabled('janitor')) {
      const janitorConfig = getDaemonConfig('janitor');
      const gated = gateRun(`janitor:${ns ?? ''}`, (janitorConfig.minIntervalSeconds ?? 300) * 1000, () =>
        janitor.run({ runCypher, log, namespace: ns }));
      gated.promise?.catch(e => {
        log('janitor', 'error', `janitor failed: ${e.message}`);
      });
    }

    // Perplexity deep research — feeds the graph with research on session topics
    // (writes to the live graph — skip for namespaced sessions)
    if (!ns && isDaemonEnabled('prowler') && session.activeTopics.length > 0) {
      log('summarize', 'info', 'triggering prowler daemon');
      prowler.deepResearch({ topics: session.activeTopics, session, runCypher, embedNeuron, log }).catch(e => {
        log('prowler', 'error', `prowler failed: ${e.message}`);
      });
    }
  };

  // Habituation on the whole turn (repeat-turn.js): this session went through
  // the same turn a while ago (the same prompt and the same reply), its summary
  // came back empty, and nothing here is waiting for a verdict. The model would
  // be asked the same question for the same answer, so it is not asked. Only
  // the model call is left out: the downstream daemons are started as after
  // any other turn, since the Stop hook is the only thing that starts them.
  // dreamer.repeatTurnHours sets the window; 0 turns the check off.
  const repeatHours = getDaemonConfig('dreamer')?.repeatTurnHours ?? DEFAULT_REPEAT_TURN_HOURS;
  if (evaluated.length === 0 && Object.keys(session.explicitFeedback || {}).length === 0) {
    const minutes = repeatOfEmptyTurn(session, repeatId, repeatHours);
    if (minutes !== null) {
      log('summarize', 'info', `summarize skipped: session ${who} went through the same turn ${minutes} min ago and its summary was empty`);
      startDownstream();
      return;
    }
  }

  // An agent turn with nothing waiting for a verdict. With
  // dreamer.agentTurnInsights false, the model is asked about an agent turn only
  // when there is a flash or explicit feedback to judge: what an agent means to
  // keep it writes on purpose (undertow_ingest). As with the repeated turn above,
  // only the model call is left out and the downstream daemons are started.
  // The default (true) sends every agent turn to the summarizer.
  if (agentSession && getDaemonConfig('dreamer')?.agentTurnInsights === false
    && evaluated.length === 0 && Object.keys(session.explicitFeedback || {}).length === 0) {
    log('summarize', 'info', `summarize skipped: agent session ${who}, nothing is waiting for a verdict (dreamer.agentTurnInsights is false)`);
    startDownstream();
    return;
  }

  // Claim the entries before the await: Stops for one session can overlap, and a
  // second Stop must not send the same entries to the judge while this one waits.
  for (const entry of evaluated) entry.judging = true;
  const release = () => { for (const entry of evaluated) entry.judging = false; };

  const SUMMARIZE_MODEL = resolveModel('summarize');
  let parsed;
  // Set when the model call failed on the connection and was made again later
  // (issue 36). The prompt below is built once and held, so a retry sends this
  // turn's excerpt and this turn's flashes however late it runs; the claim on
  // the flash entries is held for the whole wait, so no later Stop judges them.
  let retried = false;
  // Read when the model call first fails (liveVersions); null until then.
  let versionsAtStop = null;
  try {
  const summarizeSystem = agentSession ? AGENT_SUMMARIZE_SYSTEM_PROMPT : SUMMARIZE_SYSTEM_PROMPT;
  const summarizePrompt = `Transcript excerpt (end of turn):
${transcript}

Flashes that were injected this turn:
${recentFlashes.length > 0 ? recentFlashes.join('\n') : '[none]'}
${flashNeuronNames.length > 0 ? `
Existing neurons these flashes show (exact names, for "updates" and "connections"):
${flashNeuronNames.map(n => `- ${n}`).join('\n')}
` : ''}
Analyze this turn. Return JSON with insights, train_of_thought, and flash_results.`;
  const ask = async (maxTokens) => {
    const { result, attempts } = await callWithConnectionRetry(
      async () => {
        try {
          return await callAnthropic(SUMMARIZE_MODEL, summarizeSystem, summarizePrompt, maxTokens, { throwOnConnectionError: true });
        } catch (e) {
          // The call may now be made again much later: note which version of
          // each listed neuron is live at this moment, seconds after the Stop.
          versionsAtStop ??= await liveVersions({ runCypher, names: flashNeuronNames, ns, log });
          throw e;
        }
      },
      { key: turnKey, who, log, ...summarizeRetry }
    );
    if (attempts > 1) retried = true;
    return result;
  };
  let result = await ask(SUMMARIZE_MAX_TOKENS);

  // A reply cut off at the output limit is not bad JSON, it is half a reply. Say
  // so and ask once more with room to finish, rather than drop the turn at the
  // parse below. The turns that hit the limit are the ones with the most in them.
  if (result?.response?.stop_reason === 'max_tokens') {
    log('summarize', 'warn', `reply truncated at the ${SUMMARIZE_MAX_TOKENS}-token limit; retrying once with ${SUMMARIZE_RETRY_MAX_TOKENS}`);
    result = await ask(SUMMARIZE_RETRY_MAX_TOKENS);
    if (!result || result.response?.stop_reason === 'max_tokens') {
      log('summarize', 'error', result ? `reply truncated again at the ${SUMMARIZE_RETRY_MAX_TOKENS}-token limit: turn not summarized` : 'retry after a truncated reply failed: turn not summarized');
      return;
    }
  }

  // One line per summarized turn says what came back: counts and shape only,
  // never reply text. Without it a reply that fails to parse, or carries no
  // text at all, looks exactly like a turn with nothing worth keeping.
  const turnKind = agentSession ? 'agent' : (holdUnknown ? 'unknown' : 'human');
  if (!result) {
    log('summarize', 'warn', `reply (${turnKind} turn): none, the model call failed`);
    return;
  }
  const message = result.response;
  if (result.model !== SUMMARIZE_MODEL) {
    log('summarize', 'warn', `used fallback model: ${result.model}`);
  }

  const blocks = message.content; // a response with no content array throws here, as before
  const firstText = blocks[0]?.text;
  const responseText = firstText || '{}';
  const replyShape = `blocks [${blocks.map(b => b?.type || '?').join(', ')}], first block text ${typeof firstText === 'string' ? firstText.length : 0} chars, stop_reason ${message.stop_reason || 'unknown'}`;
  try {
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
    const n = (v) => (Array.isArray(v) ? v.length : 0);
    const how = !firstText ? 'no text in the first block' : (jsonMatch ? 'parsed' : 'no JSON object');
    log('summarize', firstText && jsonMatch ? 'info' : 'warn',
      `reply (${turnKind} turn): ${how}, insights ${n(parsed.insights)}, updates ${n(parsed.updates)}, train ${n(parsed.train_of_thought)}, flash_results ${n(parsed.flash_results)}`,
      { detail: replyShape });
    // Remembered only when the reply parsed and held nothing at all; a turn
    // with anything in it is forgotten, so the next one like it is summarized.
    noteTurn(session, repeatId, Boolean(firstText && jsonMatch) && n(parsed.insights) + n(parsed.updates) + n(parsed.train_of_thought) + n(parsed.flash_results) === 0);
  } catch (e) {
    log('summarize', 'warn', `reply (${turnKind} turn): JSON parse failed`, { detail: `${replyShape}; ${parseErrorShape(e)}` });
    return;
  }
  } finally {
    // Whatever happened above (no result, a malformed reply, a throw), the claim
    // is released, so the entries are never left stuck in "judging".
    release();
  }

  // A parseable flash_results closes every entry it was asked about: a flash is
  // judged only against the reply it was shown in, never a later turn's. A failed
  // or malformed call leaves the entries for the next Stop. An entry whose flashes
  // the reply did not mention gets no outcome.
  if (Array.isArray(parsed.flash_results)) {
    for (const entry of evaluated) entry.judged = true;
  }

  // Process updates to existing neurons — supersession, not overwrite:
  // the old version is archived and linked via SUPERSEDES.
  // (An agent session rewrites nothing: an update would put its text straight
  // into the live graph, past the held tier.)
  // holdAll: a turn of unknown origin in the live graph. Nothing it offers is
  // dropped and nothing goes live: insights of every kind are held, and an
  // update is held too, as a carrier neuron that names its target and is
  // applied as the usual supersession when a person releases it (held.js).
  // A session in its own namespace is already apart.
  // A held update is applied on release to the live neuron it names, so it is
  // made only for a name that was listed for the summarizer (flashNeuronNames),
  // the same rule as for an update applied at once (below): any other name is a
  // guess, and a guess that happens to match a live neuron must not replace it
  // when someone releases the carrier. An update that names no listed neuron is
  // offered as a new insight instead, which is held like the turn's others
  // (under a name of its own when a neuron already has the name it gave: see
  // the insight loop below).
  const holdAll = holdUnknown && !agentSession && !ns;
  const fromUpdates = new Set(); // the insights offered in place of an update
  if (holdAll && Array.isArray(parsed.updates) && parsed.updates.length) {
    for (const upd of parsed.updates) {
      if (!upd?.existing_name) continue;
      if (!flashNeuronNames.includes(upd.existing_name)) {
        log('summarize', 'info', 'held update not made: it names no neuron shown in this turn; held as a new insight instead');
        const offered = {
          name: upd.existing_name, node_type: 'fact',
          flash_summary: upd.flash_summary, body: upd.body, event_date: upd.event_date
        };
        fromUpdates.add(offered);
        parsed.insights = [...(Array.isArray(parsed.insights) ? parsed.insights : []), offered];
        continue;
      }
      const uid = randomUUID();
      await runCypher(`
          CREATE (n:Neuron {
            uid: $uid, name: $name, node_type: 'fact', tier: 'T2_working',
            flash_summary: $flash, body: $body,
            source: 'conversation', decay_score: 50, base_score: 50,
            times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
            created_at: datetime(), last_surfaced: datetime(),
            namespace: $ns, origin_session: $originSession, origin_kind: 'unknown',
            held_update_of: $target, held_update_reason: $reason, held_update_event_date: $eventDate
          })
        `, {
        uid, name: heldUpdateName(upd.existing_name, uid), target: upd.existing_name,
        flash: upd.flash_summary || '', body: upd.body || '', ns: HELD_NAMESPACE,
        originSession: session_id || null,
        reason: String(upd.reason || 'updated at turn summarize').slice(0, 300),
        eventDate: typeof upd.event_date === 'string' ? upd.event_date : null
      }).then(() => {
        countHeld('heldWritten'); countHeld('heldUpdates');
        log('summarize', 'info', `held update ${String(uid).slice(0, 8)}`);
      }).catch(e => log('error', 'warn', e.message));
    }
  }
  //
  // An update is applied only to a neuron whose name was listed for the
  // summarizer (flashNeuronNames): any other name is a guess, and a guess that
  // happens to match a live neuron must not replace it. An update may also name
  // a listed neuron that is gone. Such an update is not dropped: its content
  // is offered as a new insight under the name it gave and goes through the
  // insight loop below, which says in one log line what became of each (counts
  // only). Two checks keep a correction that comes back turn after turn, under
  // a differently guessed name each time, from making a near-duplicate each
  // time: the name must be free, and the content must not echo (echoOf, the
  // held-insight comparison) an insight written earlier in this turn or a
  // correction this session already kept. It is NOT compared with the neuron
  // it corrects: a correction always overlaps that neuron, so that comparison
  // would drop every correction.
  // Known limit: the comparison is on shared words, so it cannot tell the same
  // correction reworded from a second, different correction of the same fact
  // (first "trips at 94", later "trips at 92"). The later one shares most of
  // its words with the first and is counted as a repeat and not written, in
  // the same turn or a later turn of the session. Only corrections that could
  // not be applied by name take this path; one that names a listed neuron is
  // applied as a supersession every time.
  const updateFate = { kept: 0, nameTaken: 0, repeat: 0, unusable: 0, failed: 0 };
  if (!agentSession && !holdAll && Array.isArray(parsed.updates) && parsed.updates.length) {
    //
    // A turn whose model call was retried is applied late, up to about 45
    // minutes after its Stop. If the neuron an update names got a new version
    // in the meantime, the late update holds the older knowledge and is not
    // applied. The version live when the call first failed (versionsAtStop) is
    // compared with the version live now, by uid. The update is also not
    // applied when that cannot be established: no version was recorded for the
    // name, or the read now fails. A name no live neuron has is not blocked
    // here; nothing would be overwritten.
    let stale = 0;
    for (const upd of parsed.updates) {
      if (!upd || typeof upd !== 'object') continue;
      if (retried && flashNeuronNames.includes(upd.existing_name)
        && await versionChanged({ runCypher, name: upd.existing_name, ns, versions: versionsAtStop || new Map(), log })) {
        stale++;
        continue;
      }
      const superseded = flashNeuronNames.includes(upd.existing_name) && await supersedeNeuron({
        runCypher, callAnthropic, randomUUID, log,
        name: upd.existing_name, ns,
        flash: upd.flash_summary, body: upd.body,
        eventDate: upd.event_date || null,
        reason: upd.reason || 'updated at turn summarize'
      });
      if (superseded) {
        log('summarize', 'info', `SUPERSEDED: ${upd.existing_name}`, {
          detail: `reason: ${upd.reason || 'not specified'}`
        });
        embedNeuron(upd.existing_name, upd.flash_summary || '', ns).catch(e => log('error', 'warn', e.message));
      } else {
        const offered = {
          name: upd.existing_name, node_type: 'fact',
          flash_summary: upd.flash_summary, body: upd.body, event_date: upd.event_date
        };
        fromUpdates.add(offered);
        parsed.insights = [...(Array.isArray(parsed.insights) ? parsed.insights : []), offered];
      }
    }
    if (stale) {
      log('summarize', 'warn', `${stale} of ${parsed.updates.length} update(s) from a retried turn not applied: the neuron changed after the turn's Stop, or that could not be checked`);
    }
  }

  // Create insight neurons. From an agent session only a lesson, procedure or
  // decision is written, and it is held: it goes into the quarantine namespace,
  // which no recall path reads, until a chase or a used/useful verdict releases
  // it (held.js). A session that declared its own namespace is already apart
  // from the live graph, so its insights stay in that namespace.
  const held = (agentSession && !ns) || holdAll;
  // origin_kind of what this turn writes (new insights and topic neurons):
  //   'agent'             an agent session
  //   'unknown'           held, because a roster did not answer (policy 'hold')
  //   'roster-unanswered' written live while a roster did not answer (policy
  //                       'live'): taken for a person's, never confirmed
  //   'human'             everything else
  // An update that supersedes a neuron keeps no origin of its own, so a
  // correction applied during an outage is not marked.
  const originKind = agentSession ? 'agent' : (holdUnknown ? 'unknown' : (rosterUnanswered ? 'roster-unanswered' : 'human'));
  const insightNs = held ? HELD_NAMESPACE : ns;
  if (agentSession) {
    // Counted, not only logged: a turn where the model offered nothing is
    // otherwise invisible (GET /undertow/keeper shows these).
    countHeld('agentTurns');
    countHeld('insightsOffered', parsed.insights?.length || 0);
    if (!parsed.insights?.length) countHeld('zeroInsightTurns');
  }
  if (parsed.insights?.length) {
    const injected = held ? await recentlyInjected(session, runCypher, ns, log, stopAt) : [];
    const writtenThisTurn = [];
    for (const offered of parsed.insights) {
      const fromUpdate = fromUpdates.has(offered);
      // One unusable insight, or one failed write, must not cost the turn its
      // other insights: each is handled on its own.
      try {
      const insight = usableInsight(offered, log);
      if (!insight) { if (fromUpdate) updateFate.unusable++; continue; }
      if (fromUpdate && echoOf(insight, [...writtenThisTurn, ...(session.keptCorrections || [])])) {
        updateFate.repeat++;
        continue;
      }
      const kind = agentSession ? durableKind(insight) : null;
      if (agentSession && !kind) {
        countHeld('droppedNoKind');
        log('summarize', 'info', 'agent session: insight not written, no durable kind', { detail: `kind: ${insight?.kind ?? 'none'}` });
        continue;
      }
      // A held insight that restates a neuron just injected into this session is
      // an echo, not new knowledge: not written. The matched (live) neuron is
      // logged so the skip can be audited; the insight's own name is not.
      // An update held as an insight is not compared: it corrects a neuron, and
      // when that neuron was injected under a name the update did not give, the
      // correction overlaps it and would always be dropped (the same reason a
      // correction is never compared with the neuron it corrects, above).
      const echo = held && !fromUpdate ? echoOf(insight, injected) : null;
      if (echo) {
        countHeld('skippedEcho');
        log('summarize', 'info', `held insight skipped: echo of injected neuron ${echo.neuron.name} (${echo.neuron.uid ?? 'no uid'})`, { detail: `overlap ${echo.score.toFixed(2)}` });
        continue;
      }
      // A held insight must not take a name a live neuron has, or it could never be released.
      const existing = await runCypher(
        `MATCH (n:Neuron {name: $name}) WHERE ${nsPredicate('n')}${held ? ' OR n.namespace = $held' : ''} RETURN n.name LIMIT 1`,
        held ? { name: insight.name, ns, held: HELD_NAMESPACE } : { name: insight.name, ns }
      );
      const uid = randomUUID();
      let name = insight.name;
      // A held update refused because it named no neuron shown in its turn
      // usually guessed the name of a neuron that exists. It is held under a
      // name of its own (the guess with a short suffix), not dropped: the
      // person who reviews held neurons decides what it corrects.
      const renamed = existing.length > 0 && held && fromUpdate;
      if (renamed) {
        name = `${insight.name} (held ${String(uid).slice(0, 8)})`;
        log('summarize', 'info', 'held update kept under a name of its own: a neuron already has the name it gave');
      } else if (existing.length > 0 && (agentSession || held)) {
        // Counted and logged, never named: an insight from an agent session or
        // a turn of unknown origin that is not written must still leave a trace.
        countHeld('skippedNameTaken');
        log('summarize', 'info', `insight (${kind || 'unknown origin'}) not written: a neuron already has its name`);
      }
      if (existing.length > 0 && fromUpdate && !renamed) updateFate.nameTaken++;
      if (existing.length === 0 || renamed) {
        const eventDate = typeof insight.event_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(insight.event_date) ? insight.event_date : null;
        await runCypher(`
            CREATE (n:Neuron {
              uid: $uid, name: $name, node_type: $type, tier: $tier,
              flash_summary: $flash, body: $body,
              source: 'conversation', decay_score: 50, base_score: 50,
              times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
              created_at: datetime(), last_surfaced: datetime(),
              project: $project, namespace: $ns,
              origin_session: $originSession, origin_kind: $originKind, durable_kind: $durableKind,
              event_date: CASE WHEN $eventDate IS NULL THEN NULL ELSE date($eventDate) END
            })
          `, {
          uid, name,
          type: agentSession ? nodeTypeForKind(kind) : coerceNodeType(insight.node_type, 'insight'),
          tier: insight.tier || 'T2_working', flash: insight.flash_summary,
          body: insight.body || '', project, ns: insightNs, eventDate,
          originSession: session_id || null, originKind, durableKind: kind
        });
        const written = { name, flash_summary: insight.flash_summary, body: insight.body || '' };
        writtenThisTurn.push(written);
        if (fromUpdate) {
          updateFate.kept++;
          session.keptCorrections = [...(session.keptCorrections || []), written].slice(-MAX_KEPT_CORRECTIONS);
        }
        // A held insight of unknown origin keeps the connections it offered as
        // data: edges cannot cross into the live graph, so they are made when
        // the neuron is released (held.js). Nothing the turn offered is lost.
        if (holdAll) {
          const heldConns = packConnections(insight.connections, connectionTarget, name);
          if (heldConns) {
            await runCypher(
              `MATCH (n:Neuron {uid: $uid}) WHERE n.namespace = $held SET n.held_connections = $conns`,
              { uid, held: HELD_NAMESPACE, conns: heldConns }
            ).catch(e => log('error', 'warn', e.message));
          }
        }

        // Create connections for insights (never for a held one: a held neuron
        // has no edges into the live graph; Spider links it once released)
        if (!agentSession && !held && insight.connections?.length) {
          for (const conn of insight.connections) {
            // No usable target: nothing to link. Sending the query anyway failed in
            // the driver ("Expected parameter(s): tgt") and logged a warning per edge.
            const tgt = connectionTarget(conn);
            if (!tgt) continue;
            // An insight never links to itself.
            if (tgt === insight.name) continue;
            const linked = await runCypher(`
                MATCH (src:Neuron {name: $src})
                WHERE ${nsPredicate('src')}
                MATCH (tgt:Neuron {name: $tgt})
                WHERE ${nsPredicate('tgt')}
                CREATE (src)-[:SYNAPSE {
                  weight: $weight, edge_type: $edgeType,
                  context: $context, created_at: datetime()
                }]->(tgt)
                RETURN tgt.name AS linked
              `, {
              src: insight.name, tgt, ns,
              weight: conn.weight || 0.5, edgeType: conn.edge_type || 'associative',
              context: conn.context || ''
            }).catch(e => { log('error', 'warn', e.message); return null; });
            // The model named a neuron that does not exist here: no edge was made.
            if (Array.isArray(linked) && linked.length === 0) {
              log('summarize', 'info', `connection target not found: "${tgt}" (from "${insight.name}")`);
            }
          }
        }
        // A held insight is logged by kind and uid, never by name, and gets no
        // embedding until it is released: it must not take a vector-search slot.
        if (held) {
          countHeld('heldWritten');
          if (holdAll) countHeld('heldOnUnknownInsights');
          log('summarize', 'info', `held insight (${kind || 'unknown origin'}) ${String(uid).slice(0, 8)}`);
        } else {
          log('summarize', 'info', `insight: ${insight.name}`);
          embedNeuron(insight.name, insight.flash_summary, insightNs).catch(e => log('error', 'warn', e.message));
        }
      }
      } catch (e) {
        if (fromUpdate) updateFate.failed++;
        log('summarize', 'error', `insight not written: ${e.message}`);
      }
    }
  }
  if (fromUpdates.size) {
    const parts = [
      [updateFate.kept, 'kept as new insight(s)'],
      [updateFate.nameTaken, 'not written, a neuron already has the name given'],
      [updateFate.repeat, 'not written, a repeat of an insight of this turn or of a correction already kept this session'],
      [updateFate.unusable, 'not written, nothing usable in it'],
      [updateFate.failed, 'not written, the write failed']
    ].filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
    log('summarize', 'warn', `${fromUpdates.size} of ${parsed.updates.length} update(s) not applied (the name given was not a listed neuron's, or no live neuron has it): ${parts.join('; ')}`);
  }

  // Record train of thought. A topic neuron is written to the session's own
  // graph whoever the session is (it is a label, not knowledge, and is not
  // held), so it records its origin the way an insight does: which session
  // wrote it and what kind of session that was. The flash entries are already closed above and
  // their outcomes are applied below, so a failed topic write must not end the
  // turn here: it is logged and the rest of the turn goes on.
  if (parsed.train_of_thought?.length > 1) {
    const topics = parsed.train_of_thought;
    try {
      for (let i = 0; i < topics.length - 1; i++) {
        // Ensure topic neurons exist
        for (const topic of [topics[i], topics[i + 1]]) {
          const exists = await runCypher(
            `MATCH (n:Neuron {name: $name}) WHERE ${nsPredicate('n')} RETURN n.name LIMIT 1`,
            { name: topic, ns }
          );
          if (exists.length === 0) {
            await runCypher(`
                CREATE (n:Neuron {
                  uid: $uid, name: $name, node_type: 'topic', tier: 'T1_index',
                  flash_summary: $name, body: '',
                  source: 'conversation', decay_score: 50, base_score: 50,
                  times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
                  created_at: datetime(), last_surfaced: datetime(),
                  project: $project, namespace: $ns,
                  origin_session: $originSession, origin_kind: $originKind
                })
              `, { name: topic, uid: randomUUID(), project, ns, originSession: session_id || null, originKind });
          }
        }

        // Create temporal synapse
        await runCypher(`
            MATCH (a:Neuron {name: $src})
            WHERE ${nsPredicate('a')}
            MATCH (b:Neuron {name: $tgt})
            WHERE ${nsPredicate('b')}
            CREATE (a)-[:SYNAPSE {
              weight: 0.5, edge_type: 'temporal',
              context: 'Train of thought progression', created_at: datetime()
            }]->(b)
          `, { src: topics[i], tgt: topics[i + 1], ns }).catch(e => log('error', 'warn', e.message));
      }
      log('summarize', 'info', `train: ${topics.join(' → ')}`);
    } catch (e) {
      log('summarize', 'error', `train of thought not fully written: ${e.message}`);
    }
  }

  // Explicit feedback (POST /undertow/feedback) is ground truth and overrides Sonnet's
  // inference for the neurons it names. If Sonnet returned no flash_result covering a
  // fed-back neuron, add a synthetic one so the normal pursuit/dismissal path below
  // still applies it (synthetic results touch ONLY the fed-back neurons).
  const feedbackDone = new Set();
  // Which entry and which of its neurons a flash result speaks for. Sonnet's results
  // resolve only against the entries evaluated at this Stop; a synthetic (feedback)
  // result carries its own entry, which may already be judged. An entry with a
  // per-flash mapping (flashNeurons, parallel to flashes) attributes a flash to its
  // own neuron; without one (haiku/both) the flash speaks for the whole entry.
  const neuronsFor = (fr) => {
    if (fr.synthetic) {
      return { entry: fr.entry, neurons: fr.entry.sourceNeurons.filter(n => verdictToOutcome(session.explicitFeedback?.[n]?.verdict)) };
    }
    // Exact text first; a trimmed or re-punctuated echo second.
    const entry = evaluated.find(pf => pf.flashes.some(f => f === fr.flash_text))
      || evaluated.find(pf => pf.flashes.some(f => sameFlash(f, fr.flash_text)));
    if (!entry) return null;
    if (!Array.isArray(entry.flashNeurons)) return { entry, neurons: entry.sourceNeurons };
    const exact = entry.flashNeurons.filter((n, i) => entry.flashes[i] === fr.flash_text);
    return { entry, neurons: exact.length ? exact : entry.flashNeurons.filter((n, i) => sameFlash(entry.flashes[i], fr.flash_text)) };
  };
  const fbEntries = Object.entries(session.explicitFeedback || {});
  if (fbEntries.length) {
    parsed.flash_results = Array.isArray(parsed.flash_results) ? parsed.flash_results : [];
    for (const [fbName, fb] of fbEntries) {
      const outcome = verdictToOutcome(fb.verdict);
      if (!outcome) { delete session.explicitFeedback[fbName]; continue; }
      const entry = [...session.pendingFlashes].reverse().find(pf => pf.sourceNeurons.includes(fbName));
      if (!entry) {
        // Nothing to route through the pursuit path (flash entry gone): apply directly.
        await applyVerdictToNeuron({ runCypher, name: fbName, ns, verdict: fb.verdict, note: fb.note, log })
          .catch(e => log('error', 'warn', e.message));
        delete session.explicitFeedback[fbName];
        continue;
      }
      const covered = parsed.flash_results.some(fr => neuronsFor(fr)?.neurons.includes(fbName));
      if (!covered) {
        parsed.flash_results.push({ flash_text: entry.flashes[0], status: outcome.status, synthetic: true, entry });
      }
    }
  }

  // Process pursuit/dismissal (with fair domain scoring)
  if (parsed.flash_results?.length) {
    // One outcome per neuron per entry per Stop, pursued winning over dismissed —
    // an entry with k flashes must not hand each of its neurons k outcomes.
    const outcomes = new Map(); // entry -> Map(neuron -> status)
    for (const fr of parsed.flash_results) {
      const hit = neuronsFor(fr);
      if (!hit) continue;
      if (!outcomes.has(hit.entry)) outcomes.set(hit.entry, new Map());
      const byNeuron = outcomes.get(hit.entry);
      for (const neuronName of hit.neurons) {
        if (fr.status === 'pursued' || !byNeuron.has(neuronName)) byNeuron.set(neuronName, fr.status);
      }
    }

    // What was actually applied, for the per-flash log below.
    // Inferred pursuits (no explicit feedback) that only restate the neuron.
    const inferredPursued = [...new Set([...outcomes.values()].flatMap(byNeuron => [...byNeuron]
      .filter(([n, st]) => st === 'pursued' && !verdictToOutcome(session.explicitFeedback?.[n]?.verdict))
      .map(([n]) => n)))];
    const restated = await restatedNeurons(inferredPursued, paragraphs, runCypher, ns, log);

    const applied = new Map(); // entry -> Map(neuron -> 'pursued' | 'dismissed' | 'skipped' | 'restated')
    for (const [flashEntry, byNeuron] of outcomes) {
      applied.set(flashEntry, new Map());

      // Track which neurons have already been reinforced this session (consolidation window)
      session.pursuedThisSession = session.pursuedThisSession || new Set();

      for (const [neuronName, inferredStatus] of byNeuron) {
        const isInDomain = flashEntry.neuronDomains?.[neuronName] !== false;
        const contributingDaemon = flashEntry.neuronDaemons?.[neuronName] || 'impulse';

        // Explicit feedback wins over inference: used/useful => pursued,
        // irrelevant/wrong => dismissed (cross-project dismissal stays neutral below).
        // 'wrong' also flags the neuron for human review; nothing is auto-corrected.
        const fb = session.explicitFeedback?.[neuronName];
        const fbOutcome = fb ? verdictToOutcome(fb.verdict) : null;
        if (fbOutcome) {
          if (feedbackDone.has(neuronName)) continue; // applied once per summarize
          feedbackDone.add(neuronName);
          if (fbOutcome.flagReview) {
            await flagNeuronForReview({ runCypher, name: neuronName, ns, note: fb.note, log })
              .catch(e => log('error', 'warn', e.message));
          }
        }
        const status = fbOutcome ? fbOutcome.status : inferredStatus;
        const restatement = !fbOutcome && status === 'pursued' ? restated.get(neuronName) : null;
        if (restatement) {
          // Neutral: no pursuit reward, no dismissal, no counters.
          applied.get(flashEntry).set(neuronName, 'restated');
          log('summarize', 'info', `pursuit withheld: restatement of ${neuronName} (${restatement.neuron.uid ?? 'no uid'})`, { detail: `overlap ${restatement.score.toFixed(2)}` });
          continue;
        }
        applied.get(flashEntry).set(neuronName, status === 'pursued' ? 'pursued' : isInDomain ? 'dismissed' : 'skipped');

        if (status === 'pursued') {
          // Consolidation window: only reinforce score/weights once per session per neuron
          const alreadyReinforced = session.pursuedThisSession.has(neuronName);

          // +10 capped at 100, the same cap as chase (chase.js) and explicit
          // feedback without a session (curated.js applyVerdictToNeuron).
          await runCypher(`
              MATCH (n:Neuron {name: $name})
              WHERE ${nsPredicate('n')}
              SET n.times_pursued = n.times_pursued + 1,
                  n.base_score = CASE WHEN NOT $reinforce THEN n.base_score
                                      WHEN n.base_score + 10 > 100 THEN 100
                                      ELSE n.base_score + 10 END,
                  n.last_surfaced = datetime()
            `, { name: neuronName, reinforce: !alreadyReinforced, ns }).catch(e => log('error', 'warn', e.message));

          // Per-daemon pursuit counter
          await runCypher(`
              MERGE (d:DaemonStat {name: $daemon})
              ON CREATE SET d.pursued = 1, d.dismissed = 0
              ON MATCH SET d.pursued = coalesce(d.pursued, 0) + 1
            `, { daemon: contributingDaemon }).catch(e => log('error', 'warn', e.message));

          // Per-day counter for the health window (live graph only)
          await recordPursuitDay({ runCypher, status: 'pursued', ns, log });

          if (!alreadyReinforced) {
            // Strengthen outbound synapses only (directional reinforcement)
            await runCypher(`
                MATCH (n:Neuron {name: $name})-[s:SYNAPSE]->()
                WHERE ${nsPredicate('n')}
                SET s.weight = CASE WHEN s.weight + 0.05 > 0.95 THEN 0.95 ELSE s.weight + 0.05 END
              `, { name: neuronName, ns }).catch(e => log('error', 'warn', e.message));
            session.pursuedThisSession.add(neuronName);

            // Interference suppression: neurons in the same community
            await runCypher(`
                MATCH (pursued:Neuron {name: $name})
                WHERE pursued.community_id IS NOT NULL
                AND ${nsPredicate('pursued')}
                MATCH (similar:Neuron)
                WHERE similar.community_id = pursued.community_id
                AND ${nsPredicate('similar')}
                AND similar.name <> pursued.name
                AND similar.name IN $otherNeurons
                SET similar.base_score = CASE WHEN similar.base_score > 5 THEN similar.base_score - 2 ELSE similar.base_score END
              `, { name: neuronName, otherNeurons: flashEntry.sourceNeurons, ns }).catch(e => log('error', 'warn', e.message));
          }
        } else if (isInDomain) {
          // FAIR DISMISSAL: Only penalize if neuron is from the same project.
          // last_surfaced is left alone: retrieval reads it as freshness, so
          // refreshing it here made a dismissed neuron rank as fresh.
          await runCypher(`
              MATCH (n:Neuron {name: $name})
              WHERE ${nsPredicate('n')}
              SET n.times_dismissed = n.times_dismissed + 1
            `, { name: neuronName, ns }).catch(e => log('error', 'warn', e.message));

          // Per-daemon dismissal counter (same-domain only — cross-project skips
          // are intentionally not counted against the daemon)
          await runCypher(`
              MERGE (d:DaemonStat {name: $daemon})
              ON CREATE SET d.pursued = 0, d.dismissed = 1
              ON MATCH SET d.dismissed = coalesce(d.dismissed, 0) + 1
            `, { daemon: contributingDaemon }).catch(e => log('error', 'warn', e.message));

          // Per-day counter for the health window (live graph only)
          await recordPursuitDay({ runCypher, status: 'dismissed', ns, log });

          // Weaken related synapses (same-project dismissal only)
          await runCypher(`
              MATCH (n:Neuron {name: $name})-[s:SYNAPSE]-()
              WHERE ${nsPredicate('n')}
              SET s.weight = CASE WHEN s.weight - 0.02 < 0.0 THEN 0.0 ELSE s.weight - 0.02 END
            `, { name: neuronName, ns }).catch(e => log('error', 'warn', e.message));
        } else {
          // Cross-project dismissal — neutral skip, no penalty
          log('summarize', 'info', `pursuit: ○ skip (cross-project) "${neuronName.substring(0, 50)}"`, { detail: 'no penalty — wrong domain' });
        }
      }
    }
    // Log each flash result individually so the monitor shows what happened
    for (const fr of parsed.flash_results) {
      const flashPreview = (fr.flash_text || '').substring(0, 80);
      const frHit = fr.status === 'pursued' ? neuronsFor(fr) : null;
      const allRestated = frHit && frHit.neurons.length > 0
        && frHit.neurons.every(n => applied.get(frHit.entry)?.get(n) === 'restated');
      if (allRestated) {
        log('summarize', 'info', `pursuit: ○ restatement "${flashPreview}"`, { detail: 'agent restated the flash: not counted as pursuit' });
      } else if (fr.status === 'pursued') {
        log('summarize', 'info', `pursuit: ✓ "${flashPreview}"`, { detail: 'base_score +10, synapses strengthened' });
      } else {
        const hit = neuronsFor(fr);
        const did = hit ? hit.neurons.map(n => applied.get(hit.entry)?.get(n)) : [];
        const count = (what) => did.filter(d => d === what).length;
        const parts = [];
        if (count('dismissed')) parts.push(`same-domain dismissal — times_dismissed +1 on ${count('dismissed')} neuron(s)`);
        if (count('skipped')) parts.push(`${count('skipped')} cross-project neuron(s) skipped, no penalty`);
        if (count('pursued')) parts.push(`${count('pursued')} neuron(s) pursued via another flash or explicit feedback`);
        const detail = !hit ? 'no matching pending flash — nothing applied' : parts.join('; ') || 'nothing applied';
        log('summarize', 'info', `pursuit: ✗ "${flashPreview}"`, { detail });
      }
    }
    log('summarize', 'info', `pursuit detection: ${parsed.flash_results.length} flashes evaluated`);
  }
  // Consume the explicit feedback that was applied above.
  for (const name of feedbackDone) delete session.explicitFeedback[name];
  if (feedbackDone.size) log('summarize', 'info', `explicit feedback applied: ${[...feedbackDone].join(', ').substring(0, 200)}`);

  // Update active topics. A retried turn is an older one: its topics go behind
  // the ones newer turns have put there since.
  if (parsed.train_of_thought?.length) {
    session.activeTopics = [...new Set(retried
      ? [...session.activeTopics, ...parsed.train_of_thought]
      : [...parsed.train_of_thought, ...session.activeTopics])].slice(0, 10);
  }

  startDownstream(retried);
}

// --- Session-start handler (SessionStart hook) ---

async function handleSessionStart({ req_body, session, runCypher, callAnthropic, log }) {
  const { cwd } = req_body;
  const ns = req_body.namespace ?? session.namespace ?? null;
  if (ns) session.namespace = ns;

  // Load T1 neurons
  const t1Neurons = await runCypher(`
      MATCH (n:Neuron)
      WHERE n.tier = 'T1_index' AND n.decay_score > 20
      AND ${livePredicate('n')}
      RETURN n.name AS name, n.flash_summary AS flash, n.node_type AS type
      ORDER BY n.decay_score DESC LIMIT 20
    `, { ns });

  if (t1Neurons.length === 0) {
    return { responseJson: {} };
  }

  const startResult = await callAnthropic(resolveModel('query'), SESSION_START_SYSTEM_PROMPT, `Working directory: ${cwd || 'unknown'}

T1 index neurons:
${t1Neurons.map(n => `- [${n.type}] ${n.name}: ${n.flash}`).join('\n')}

Select the most relevant memories for this session.`, 400);
  if (!startResult) return { responseJson: {} };

  const responseText = startResult.response.content[0]?.text || '';
  if (responseText.trim()) {
    log('session-start', 'info', 'T1 context injected', { detail: responseText.substring(0, 200) });
    return {
      responseJson: { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `[UNDERTOW-SESSION-START]\n${responseText}` } }
    };
  } else {
    log('session-start', 'info', 'no relevant T1 context');
    return { responseJson: {} };
  }
}

// --- Rehydrate handler (PostCompact hook) ---

async function handleRehydrate({ req_body, session, runCypher, log }) {
  // Compaction took earlier flashes out of the context: Impulse may show those
  // neurons again (it ignores injections at or before this time). pendingFlashes
  // itself is left alone, since Dreamer may still judge entries in it.
  session.reflashResetAt = Date.now();
  if (session.activeTopics.length === 0) {
    return { responseJson: {} };
  }
  const ns = req_body.namespace ?? session.namespace ?? null;

  const relevant = await runCypher(`
      UNWIND $topics AS topicName
      MATCH (n:Neuron)
      WHERE (n.name = topicName OR n.flash_summary CONTAINS topicName)
      AND ${livePredicate('n')}
      RETURN DISTINCT n.name AS name, n.flash_summary AS flash, n.decay_score AS score
      ORDER BY score DESC LIMIT 10
    `, { topics: session.activeTopics, ns });

  if (relevant.length === 0) {
    return { responseJson: {} };
  }

  const context = `[UNDERTOW-REHYDRATE] Re-injecting ${relevant.length} memories after compaction:\n${relevant.map(r => `- ${r.name}: ${r.flash}`).join('\n')}`;
  log('rehydrate', 'info', `re-injected ${relevant.length} memories`);
  return {
    responseJson: { hookSpecificOutput: { hookEventName: 'PostCompact', additionalContext: context } }
  };
}

// Stop-hook entry that applies turn habituation: a habituated turn is a
// routine repeat, so no daemon takes a turn there. 'repeat' skips everything;
// 'plumbing' skips only Wonder's prepare (task notifications often carry real
// work, so Dreamer/Spider/Janitor/Prowler still run - deliberate carve-out).
async function summarizeForTurn(deps, keeper) {
  const sid = deps.req_body.session_id || 'default';
  const reason = keeper.turnHabituation(sid);
  if (reason === 'repeat') {
    keeper.countFastPath(sid);
    deps.log('keeper', 'info', `habituated turn (repeat) - skipped (${String(sid).slice(0, 8)})`);
    return { skipped: true };
  }
  // Who is on the other end decides what Dreamer may write (see held.js). The
  // rosters are asked first (the Stop response is already sent), so a session a
  // roster lists is known as an agent before it is classed. (A roster is a
  // configured URL that lists the automated agent sessions now running.) With the Keeper's
  // agentInsights on, an agent session is summarized like a person's.
  // When a roster did not answer and nothing else says who the session is, the
  // session may be a person's: the turn is summarized by the ordinary prompt and
  // EVERYTHING it offers is held, whatever its kind, marked origin 'unknown'.
  // A held insight can be released; one written live cannot be taken back. The
  // kind rule and the agent prompt apply only to a session known to be an agent.
  // The session is not flagged, so the next turn asks again.
  //
  // With agentRosterUnreachable 'live' (the default) such a turn is not held:
  // it is taken for a person's and written live. Nothing confirmed that it is
  // a person's, so what it writes is marked origin 'roster-unanswered' instead
  // of 'human' (rosterUnanswered below), and can be found later by that value.
  let unanswered = false;
  const roster = await keeper.askRoster(sid, undefined, { onUnanswered: () => { unanswered = true; } });
  const who = keeper.sessionKind(sid, deps.req_body.cwd);
  let agentSession = false;
  let holdUnknown = false;
  if (!keeper.agentInsightsEnabled()) {
    if (who.kind === 'agent') agentSession = true;
    else if (roster === 'unknown' && who.why !== 'declared') {
      holdUnknown = true;
      countHeld('heldOnUnknownTurns');
      deps.log('keeper', 'info', `a roster did not answer: turn of ${String(sid).slice(0, 8)} is held as unknown`);
    }
  }
  // A session declared human, or already known as an agent, is not in doubt.
  const rosterUnanswered = unanswered && who.kind !== 'agent' && who.why !== 'declared';
  await handleSummarize({ ...deps, skipWonder: reason === 'plumbing', agentSession, holdUnknown, rosterUnanswered });
  return { skipped: false };
}

export { connectionTarget, echoOf, ECHO_THRESHOLD, restatementOf, assistantParagraphs, restatementParagraphs, parseErrorShape };
export { parseTurn, readTurnText, buildTranscriptExcerpt, summarizeForTurn, SUMMARIZE_SYSTEM_PROMPT, AGENT_SUMMARIZE_SYSTEM_PROMPT, SESSION_START_SYSTEM_PROMPT, handleSummarize, handleSessionStart, handleRehydrate };
