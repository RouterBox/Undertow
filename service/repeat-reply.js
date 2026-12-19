// Habituation on the reply side (Dreamer, Stop hook).
//
// The Keeper habituates a repeated PROMPT. A session that is woken by something
// other than a repeated prompt (a task notification, a timer whose text changes)
// still often answers the same way every time: "nothing changed", "still
// running". Summarizing such a turn costs a model call and returns nothing, the
// same nothing as the time before.
//
// So Dreamer remembers, per session, the replies whose summary came back empty
// (no insight, no update, no train of thought, no flash verdict). A later turn
// of the same session with the same reply, ids and numbers aside, inside the
// window is not summarized again. A reply that differs in any word is
// summarized as before, and so is any turn that has a flash to judge or
// explicit feedback waiting. What decides is what the turn wrote, never who or
// what the session is.

import { createHash } from 'crypto';
import { normalizeIds } from './normalize-text.js';

const MAX_REMEMBERED = 50; // per session; the oldest is dropped first
export const DEFAULT_REPEAT_REPLY_HOURS = 6;

// The reply of a turn as one key: the assistant's text blocks and tool calls,
// in order, normalized. `reply` is parseTurn's list ({ text } or { tool }).
// null when the turn has no reply to compare.
export function replyKey(reply) {
  if (!Array.isArray(reply) || reply.length === 0) return null;
  const body = reply.map(r => (r.text !== undefined ? `Assistant: ${r.text}` : `[tool] ${r.tool}`)).join('\n');
  const norm = normalizeIds(body);
  return norm ? createHash('sha1').update(norm).digest('hex') : null;
}

// Minutes since the same reply was summarized and came back empty, or null when
// it was not (or not inside the window, or the check is off with hours <= 0).
export function repeatOfEmptyReply(session, key, hours = DEFAULT_REPEAT_REPLY_HOURS, now = Date.now()) {
  if (!key || !(hours > 0)) return null;
  const at = session.emptyReplies?.get(key);
  if (at === undefined || now - at >= hours * 3600_000) return null;
  return Math.round((now - at) / 60_000);
}

// Record what the summary of this reply held. Empty: remembered (the time is
// refreshed). Not empty: forgotten, so the next turn like it is summarized.
export function noteReply(session, key, empty, now = Date.now()) {
  if (!key) return;
  const seen = (session.emptyReplies ??= new Map());
  seen.delete(key);
  if (!empty) return;
  seen.set(key, now);
  while (seen.size > MAX_REMEMBERED) seen.delete(seen.keys().next().value);
}
