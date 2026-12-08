// chase-route.js — the handler for POST /undertow/chase.
//
// A chase is the strongest pursuit signal: the caller followed a memory up.
// It rewards a live neuron (chase.js), and when the neuron is a held one it is
// first released to the live graph, if the caller may (held.js: canRelease).
//
// It lives outside server.js so it can be tested with stubs: everything that
// touches the database is passed in.

import keeper from './daemons/keeper.js';
import { sanitizeNamespace, livePredicate } from './namespaces.js';
import { isHeld, releaseHeld, canRelease, countHeld } from './held.js';
import { rewardChase } from './chase.js';
import { recordPursuitDay } from './pursuit-day.js';

/**
 * deps: isEnabled() -> bool, sessionNamespace(sessionId) -> the namespace a
 * session is known to work in or null, runCypher, embedNeuron, randomUUID, log.
 */
export function createChaseRoute({ isEnabled, sessionNamespace = () => null, runCypher, embedNeuron, randomUUID, log }) {
  return async function chaseRoute(req, res) {
    if (!isEnabled()) return res.json({ status: 'disabled' });
    try {
      const body = req.body || {};
      const { session_id } = body;
      const uid = typeof body.uid === 'string' && /^[0-9a-f-]{8,36}$/i.test(body.uid.trim()) ? body.uid.trim().toLowerCase() : null;
      let neuron = body.neuron;
      if (!neuron && !uid) return res.status(400).json({ error: 'neuron name required' });
      // A client in its own namespace chases its own neurons; the live graph by
      // default. (`||`, not `??`: an empty session id or namespace means the live graph.)
      const ns = sanitizeNamespace(body.namespace) ?? (sessionNamespace(session_id) || null);

      // A chase by a human session is use: a held neuron (written from an agent
      // session) joins the live graph. By name when no live neuron has that name
      // (a chase by name means the live one). By uid when a held neuron has that
      // uid (from GET /undertow/held: the way to reach a held neuron whose name a
      // live one also has). A uid that matches no held neuron is not a held
      // chase: with a name the chase goes on as an ordinary one by that name
      // (a caller may pass a live neuron's uid along); with no name nothing matched.
      // An agent session, an unknown session or no session id releases nothing.
      // (Held neurons belong to the live graph: none of this applies in a client namespace.)
      let released = null;
      if (ns === null) {
        const heldByUid = uid ? await isHeld({ runCypher, uid }) : false;
        const liveExists = !heldByUid && neuron
          ? (await runCypher(`MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')} RETURN n.name AS name LIMIT 1`, { name: neuron, ns: null })).length > 0
          : false;
        if (heldByUid || (neuron && !liveExists && await isHeld({ runCypher, name: neuron }))) {
          const may = await canRelease(keeper, session_id, { cwd: body.cwd });
          if (!may.ok) {
            countHeld('releaseRefused');
            log('keeper', 'info', 'chase of a held neuron: not released', { detail: may.reason });
            return res.json({ status: 'held', neuron: neuron || null, released: false, reason: may.reason, note: 'this neuron is held (written from an agent session); it was not released or rewarded. See GET /undertow/held' });
          }
          released = await releaseHeld({ runCypher, name: heldByUid ? null : neuron, uid: heldByUid ? uid : null, by: 'chase', log, randomUUID });
          if (!released.released) return res.status(404).json({ status: 'not_found', error: 'no held neuron matched', neuron: neuron || null });
          neuron = released.name;
          embedNeuron(released.name, released.flash_summary).catch(e => log('error', 'warn', e.message));
        }
      }
      if (!neuron) return res.status(404).json({ status: 'not_found', error: 'no held neuron matched', neuron: null });

      // Strong pursuit reward (+15 base_score, synapses +0.08), inside the caller's
      // namespace only: the current version of the neuron there, never a held one
      // or a same-named neuron elsewhere.
      const rewarded = await rewardChase({ runCypher, name: neuron, ns, log });

      // MATCH found nothing: don't tell the caller the reward landed.
      if (rewarded === false) {
        return res.status(404).json({ status: 'not_found', error: `no live neuron named "${neuron}"`, neuron });
      }

      // Per-day counter for the health window
      await recordPursuitDay({ runCypher, status: 'pursued', ns, log });

      log('chase', 'info', `chased: ${neuron}`, { detail: 'base_score +15, synapses +0.08' });
      res.json(released
        ? { status: 'chased', neuron, released: true, connections_created: released.connections_created || 0,
            ...(released.applied_update_to ? { applied_update_to: released.applied_update_to, note: 'this was a held update: it was applied to the live neuron named here' } : {}),
            ...(released.update_target_missing ? { update_target_missing: released.update_target_missing } : {}),
            ...(released.renamed ? { renamed: true, note: 'a live neuron already had this name; the released neuron carries the name shown here' } : {}) }
        : { status: 'chased', neuron });
    } catch (e) {
      log('chase', 'error', e.message);
      res.status(500).json({ error: e.message });
    }
  };
}
