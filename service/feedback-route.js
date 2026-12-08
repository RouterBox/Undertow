// feedback-route.js — the handler for POST /undertow/feedback.
//
// An explicit ground-truth verdict on a surfaced neuron:
//   { neuron, verdict: used|useful|irrelevant|wrong, note?, session_id? }
// Recorded on the session that was shown the neuron; Dreamer applies it at the
// next Stop in place of its own pursuit inference for that neuron. With no
// matching session it is applied to the neuron directly, and a used/useful
// verdict on a held neuron releases it, if the caller may (held.js: canRelease).
//
// It lives outside server.js so it can be tested with stubs: everything that
// touches the database is passed in.

import keeper from './daemons/keeper.js';
import { sanitizeNamespace, livePredicate } from './namespaces.js';
import { HELD_NAMESPACE, isHeld, releaseHeld, canRelease, countHeld } from './held.js';
import { FEEDBACK_VERDICTS, applyVerdictToNeuron } from './daemons/curated.js';

/**
 * deps: isEnabled() -> bool, sessions (the server's Map of session id ->
 * in-memory session state; read and annotated, never added to), runCypher,
 * embedNeuron, randomUUID, log.
 */
export function createFeedbackRoute({ isEnabled, sessions, runCypher, embedNeuron, randomUUID, log }) {
  return async function feedbackRoute(req, res) {
    if (!isEnabled()) return res.json({ status: 'disabled' });
    try {
      const { neuron, verdict, note, session_id } = req.body || {};
      if (typeof neuron !== 'string' || !neuron.trim()) return res.status(400).json({ error: 'neuron name required' });
      if (!FEEDBACK_VERDICTS.includes(verdict)) return res.status(400).json({ error: `verdict must be one of: ${FEEDBACK_VERDICTS.join(', ')}` });
      const cleanNote = typeof note === 'string' ? note.substring(0, 500) : '';

      // Session resolution: explicit session_id (if it has the neuron pending), else the
      // most recently active in-memory session that was shown this neuron.
      const shown = (s) => s.pendingFlashes.some(pf => pf.sourceNeurons.includes(neuron));
      let matchedId = null;
      if (session_id && sessions.has(session_id) && shown(sessions.get(session_id))) {
        matchedId = session_id;
      } else {
        let best = -1;
        for (const [id, s] of sessions) {
          if (shown(s) && s.lastActivity > best) { best = s.lastActivity; matchedId = id; }
        }
      }

      if (matchedId) {
        const s = sessions.get(matchedId);
        s.explicitFeedback = s.explicitFeedback || {};
        s.explicitFeedback[neuron] = { verdict, note: cleanNote, ts: Date.now() };
        log('feedback', 'info', `explicit feedback: ${verdict} "${neuron.substring(0, 60)}"`, { detail: `session ${String(matchedId).slice(0, 8)}${cleanNote ? ` — ${cleanNote}` : ''}` });
        return res.json({ status: 'recorded', neuron, verdict, session: matchedId, applied: 'at next turn summarize (Dreamer)' });
      }

      // (`||`, not `??`: an empty session id or namespace means the live graph.)
      let ns = sanitizeNamespace(req.body.namespace) ?? (sessions.get(session_id)?.namespace || null);
      const exists = await runCypher(`MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')} RETURN n.name AS name LIMIT 1`, { name: neuron, ns });
      if (exists.length === 0) {
        // Not in the live graph: it may be a held neuron (written from an agent session).
        if (ns !== null || !(await isHeld({ runCypher, name: neuron }))) return res.status(404).json({ error: `no live neuron named "${neuron}"` });
        ns = HELD_NAMESPACE;
      }
      // used/useful from a human session is use: a held neuron joins the live graph.
      // From an agent session, an unknown session or with no session id it stays held
      // and the verdict is not applied (an agent must not reward what it wrote).
      const positive = verdict === 'used' || verdict === 'useful';
      const may = ns === HELD_NAMESPACE && positive ? await canRelease(keeper, session_id, { cwd: req.body.cwd }) : null;
      if (may && !may.ok) {
        countHeld('releaseRefused');
        log('keeper', 'info', 'feedback on a held neuron: not released, verdict not applied', { detail: may.reason });
        return res.json({ status: 'held', neuron, verdict, released: false, reason: may.reason, note: 'this neuron is held (written from an agent session); the verdict was not applied. See GET /undertow/held' });
      }
      await applyVerdictToNeuron({ runCypher, name: neuron, ns, verdict, note: cleanNote, log });
      let held = null;
      if (ns === HELD_NAMESPACE) {
        held = { held: true, released: false };
        if (positive) {
          const r = await releaseHeld({ runCypher, name: neuron, by: `feedback:${verdict}`, log, randomUUID });
          if (r.released) {
            held = { held: false, released: true, connections_created: r.connections_created || 0, ...(r.applied_update_to ? { applied_update_to: r.applied_update_to } : {}) };
            embedNeuron(r.name, r.flash_summary).catch(e => log('error', 'warn', e.message));
          }
        }
      }
      log('feedback', 'info', ns === HELD_NAMESPACE ? `explicit feedback applied directly: ${verdict} on a held neuron` : `explicit feedback applied directly: ${verdict} "${neuron.substring(0, 60)}"`, { detail: 'no matching session' });
      res.json({ status: 'applied_directly', neuron, verdict, session: null, ...(held || {}), note: 'no session with this neuron among its surfaced flashes; verdict applied to the neuron directly' });
    } catch (e) {
      log('feedback', 'error', e.message);
      res.status(500).json({ error: e.message });
    }
  };
}
