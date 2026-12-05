// ingest-route.js — the handler for POST /undertow/ingest.
//
// Two kinds of write arrive here (see docs/KEEPER.md, "Deliberate and
// involuntary writes"):
//   involuntary — the PostToolUse hook fires on every tool call. Gated by the
//                 Keeper: tier, habituation, agent sessions.
//   deliberate  — an agent calls the undertow_ingest tool on purpose
//                 (keeper.ingestIntent). Accepted from any session that names
//                 itself, and written to the live graph through the same Gobble.
//
// It lives outside server.js so it can be tested with stubs: everything that
// touches the database or a model is passed in.

import keeper, { ingestIntent } from './daemons/keeper.js';
import { sanitizeNamespace } from './namespaces.js';
import { mapCwdToProject } from './daemons/impulse.js';

/**
 * deps: handleIngest, isEnabled() -> bool, sessionProject(sessionId) -> the
 * project a session is known to work in or null (must not create session
 * state), and what handleIngest needs: runCypher, callAnthropic, embedNeuron,
 * getSession, randomUUID, log, getDaemonConfig.
 */
export function createIngestRoute({ handleIngest, isEnabled, sessionProject, runCypher, callAnthropic, embedNeuron, getSession, randomUUID, log, getDaemonConfig }) {
  return async function ingestRoute(req, res) {
    const intent = ingestIntent(req);

    if (intent.deliberate) {
      // The refusal conditions are known at once, so the caller is told.
      const refusal = !intent.accept ? intent.reason : (!isEnabled() ? 'Undertow is disabled' : null);
      if (refusal) {
        res.json({ status: 'refused', reason: refusal });
        log('keeper', 'info', `deliberate ingest refused: ${refusal}`);
        return;
      }
      res.json({ status: 'accepted' });
      // A deliberate write is not involuntary activity: no tool-volume credit,
      // no hook note, no ledger entry, and no tier, habituation or agent gate.
      // The off tier was refused before this route (offPlaceGuard).
      log('keeper', 'info', `deliberate ingest accepted: session ${intent.sessionId.slice(0, 8)}, tool ${String(req.body.tool_name || req.body.toolName || '').slice(0, 60)}`);
      // Project tag: the project the session is already known to work in,
      // otherwise the folder the caller reported. Read without creating
      // session state, so a later hook call from this session is not affected.
      const folder = [intent.callerCwd, req.body.cwd].find(v => typeof v === 'string' && v);
      const project = sessionProject(intent.sessionId) || mapCwdToProject(folder);
      try {
        await handleIngest({
          req_body: req.body,
          runCypher,
          callAnthropic,
          embedNeuron,
          getSession: () => ({ currentProject: project }),
          randomUUID,
          log,
          // The live graph, or the namespace the client declared. Never forced to quarantine.
          writeNamespace: sanitizeNamespace(req.body.namespace),
          skipCommandPatterns: getDaemonConfig('gobble').skipCommandPatterns
        });
      } catch (e) {
        log('ingest', 'error', e.message);
      }
      return;
    }

    // Respond immediately, process async
    res.json({});
    if (!isEnabled()) return;
    // Keeper gate: only conscious sessions form live memories; observers write
    // to quarantine; drones/candidates form nothing.
    // Tool volume is Keeper's corroborating evidence of a live agentic session
    // (and keeps long-lived sessions from expiring out of the ledger mid-flight).
    keeper.recordToolEvent(req.body.session_id || 'default');
    keeper.noteHook(req.body.session_id || 'default', req.body.hook_event_name);
    const ingestTier = keeper.tierOf(req.body.session_id || 'default');
    if (ingestTier !== 'conscious' && ingestTier !== 'observer') {
      keeper.countFastPath(req.body.session_id || 'default');
      log('keeper', 'info', `gated: ${ingestTier} session ${String(req.body.session_id || 'default').slice(0, 8)} — ingest dropped`);
      return;
    }
    // A habituated (repeat) turn is a heartbeat: Gobble takes no turn. Plumbing
    // turns still ingest (they often carry real work).
    if (keeper.turnHabituation(req.body.session_id || 'default') === 'repeat') {
      keeper.countFastPath(req.body.session_id || 'default');
      log('keeper', 'info', `habituated turn (repeat) - skipped ingest (${String(req.body.session_id || 'default').slice(0, 8)})`);
      return;
    }
    // Gobble writes nothing from an agent session, or from one a configured
    // roster could not answer for (Keeper config agentIngest). The hook has
    // already been answered above, so asking the roster delays nothing.
    const ingest = await keeper.ingestDecision(req.body.session_id || 'default', req.body.cwd);
    if (!ingest.write) return;
    log('hook', 'info', 'PostToolUse');

    try {
      await handleIngest({
        req_body: req.body,
        runCypher,
        callAnthropic,
        embedNeuron,
        getSession,
        randomUUID,
        log,
        // Observer quarantine wins; otherwise a client-declared namespace scopes the write.
        writeNamespace: ingestTier === 'observer' ? 'quarantine' : sanitizeNamespace(req.body.namespace),
        skipCommandPatterns: getDaemonConfig('gobble').skipCommandPatterns
      });
    } catch (e) {
      log('ingest', 'error', e.message);
    }
  };
}
