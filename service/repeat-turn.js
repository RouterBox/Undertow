// Habituation on the whole turn (Dreamer, Stop hook).
//
// The Keeper habituates a repeated PROMPT. A session that is woken by something
// else (a task notification, a timer) often goes through the same turn again
// and again: the same thing arrives and it answers the same way. Summarizing
// such a turn costs a model call and returns nothing, the same nothing as the
// time before.
//
// So Dreamer remembers, per session, the turns whose summary came back empty
// (no insight, no update, no train of thought, no flash verdict). A later turn
// of the same session that is the same turn again, inside the window, is not
// sent to the model. "The same turn" means the same prompt AND the same reply:
// a new fact answered with a stock "Noted." is a different turn. Only tokens
// that are ids or times by their shape are ignored in the comparison; every
// other number counts, so "0 errors" and "17 errors" are different turns, and
// so are app.js:12:34 and app.js:98:76.
// What decides is what the turn held, never who or what the session is.

import { createHash } from 'crypto';

const MAX_REMEMBERED = 50; // per session; the oldest is dropped first
export const DEFAULT_REPEAT_TURN_HOURS = 6;

// Tokens that name one occurrence of a thing and say nothing about it. Each is
// recognised by shape alone. Plain numbers, versions and names with digits in
// them (v2, web1) are left as they are. A clock time is taken for one only when
// it says so itself (a Z, or am/pm, after it): a bare 12:34 is as likely a line
// and column, a port, a ratio or a duration, and those count.
function withoutIdsAndTimes(text) {
  return String(text || '')
    .replace(/<task-id>[^<]*<\/task-id>/gi, '<task-id>#</task-id>')
    .replace(/<tool-use-id>[^<]*<\/tool-use-id>/gi, '<tool-use-id>#</tool-use-id>')
    .replace(/tasks[\\/][A-Za-z0-9_-]+\.output/g, 'tasks/#.output')
    .replace(/\btoolu_[A-Za-z0-9]+\b/g, '#id')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '#id')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?/g, '#time')
    .replace(/(?<![\w:.])\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(Z|\s?[AaPp][Mm])(?!\w)/g, '#time')
    .replace(/\s+/g, ' ')
    .trim();
}

// A turn as one key: its prompt, then the assistant's text blocks and tool
// calls in order. `turn` is parseTurn's { prompt, reply } (reply items are
// { text } or { tool }). null when there is no turn, or no reply, to compare.
export function turnKey(turn) {
  if (!turn || !Array.isArray(turn.reply) || turn.reply.length === 0) return null;
  const body = turn.reply.map(r => (r.text !== undefined ? `Assistant: ${r.text}` : `[tool] ${r.tool}`)).join('\n');
  return createHash('sha1').update(withoutIdsAndTimes(`User: ${turn.prompt ?? ''}\n${body}`)).digest('hex');
}

// Minutes since the same turn was summarized and came back empty, or null when
// it was not (or not inside the window, or the check is off with hours <= 0).
export function repeatOfEmptyTurn(session, key, hours = DEFAULT_REPEAT_TURN_HOURS, now = Date.now()) {
  if (!key || !(hours > 0)) return null;
  const at = session.emptyTurns?.get(key);
  if (at === undefined || now - at >= hours * 3600_000) return null;
  return Math.round((now - at) / 60_000);
}

// Record what the summary of this turn held. Empty: remembered (the time is
// refreshed). Not empty: forgotten, so the next turn like it is summarized.
export function noteTurn(session, key, empty, now = Date.now()) {
  if (!key) return;
  const seen = (session.emptyTurns ??= new Map());
  seen.delete(key);
  if (!empty) return;
  seen.set(key, now);
  while (seen.size > MAX_REMEMBERED) seen.delete(seen.keys().next().value);
}
