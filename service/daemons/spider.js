/**
 * Spider Daemon — Downstream graph enrichment
 *
 * Three jobs:
 * 1. Discover missing edges between semantically related neurons
 * 2. Archive neurons that were shown repeatedly and never used (opt-in)
 * 3. Pre-compute GDS scores (PageRank, betweenness, community)
 */

import { resolveModel } from '../llm.js';
import { getDaemonConfig } from './loader.js';
import { livePredicate } from '../namespaces.js';
import { HELD_NAMESPACE } from '../held.js';
import { UNJUDGED_KEEP_MS } from './impulse.js';

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

const SWEEP_EDGE_TYPES = ['causal', 'temporal', 'elaborates', 'contradicts', 'contains', 'prerequisite', 'associative'];

// The two Cypher statements GDS projects the graph from. Superseded neurons are
// archived versions: they are left out of the node set, so every edge that
// touches one must be left out of the relationship set too. GDS aborts the
// whole projection on a relationship whose endpoint is not a projected node.
const GDS_NODE_QUERY =
  'MATCH (n:Neuron) WHERE (($ns IS NULL AND n.namespace IS NULL) OR n.namespace = $ns) AND n.superseded IS NULL RETURN id(n) AS id';
const GDS_REL_QUERY =
  'MATCH (a:Neuron)-[s:SYNAPSE]-(b:Neuron) WHERE ((($ns IS NULL AND a.namespace IS NULL) OR a.namespace = $ns) AND (($ns IS NULL AND b.namespace IS NULL) OR b.namespace = $ns)) AND a.superseded IS NULL AND b.superseded IS NULL RETURN id(a) AS source, id(b) AS target, s.weight AS weight';

// What the GDS scores are computed from, as one string: which neurons and which
// synapses (their two ends and weight) the projection would hold. Each list is
// sorted and hashed, so a neuron deleted and another added, or a synapse moved
// to another neuron at the same weight, changes the signature although no count
// does. PageRank, betweenness and Louvain read nothing else, so the same
// signature means the same scores. (None of the three is given the weights
// today; they are in the signature so that stays true if one is.) null when it
// cannot be read.
async function gdsSignature(runCypher, ns = null, log = () => {}) {
  try {
    const rows = await runCypher(`
      MATCH (n:Neuron) WHERE (($ns IS NULL AND n.namespace IS NULL) OR n.namespace = $ns) AND n.superseded IS NULL
      WITH coalesce(n.uid, elementId(n)) AS k ORDER BY k
      WITH collect(k) AS nodes
      OPTIONAL MATCH (a:Neuron)-[s:SYNAPSE]->(b:Neuron)
      WHERE ((($ns IS NULL AND a.namespace IS NULL) OR a.namespace = $ns) AND (($ns IS NULL AND b.namespace IS NULL) OR b.namespace = $ns))
        AND a.superseded IS NULL AND b.superseded IS NULL
      WITH nodes, coalesce(a.uid, elementId(a)) + '>' + coalesce(b.uid, elementId(b)) + '=' + toString(coalesce(s.weight, 0.0)) AS r ORDER BY r
      WITH nodes, collect(r) AS rels
      RETURN size(nodes) AS nodes, size(rels) AS rels, apoc.util.md5(nodes) AS nodeHash, apoc.util.md5(rels) AS relHash`, { ns });
    const r = rows?.[0];
    if (!r || !r.nodeHash || !r.relHash) return null;
    const int = (v) => v?.low ?? v ?? 0;
    return `${int(r.nodes)}|${int(r.rels)}|${r.nodeHash}|${r.relHash}`;
  } catch (e) {
    log('spider', 'warn', `GDS signature query failed (the scores are recomputed as if the graph had changed): ${e.message}`);
    return null;
  }
}

// The signature the scores now in the graph were computed from, per namespace
// ('' is the live graph). In memory only: the first run after a start recomputes.
const scoredSignature = new Map();

// Phase 3 of a run. The Stop hook starts a run after most turns, and most of
// those find nothing to connect and nothing changed: recomputing then writes
// the same three scores onto every neuron again. So the recompute is skipped
// while the signature is the one the current scores were computed from. A
// signature that cannot be read, or a recompute that did not fully succeed,
// never counts as "unchanged". Returns true when it recomputed.
async function recomputeGDSIfChanged(runCypher, log, ns = null) {
  const key = ns ?? '';
  const before = await gdsSignature(runCypher, ns, log);
  if (before !== null && scoredSignature.get(key) === before) {
    log('spider', 'info', 'phase 3: GDS scores are current (the neurons, synapses and weights are the ones they were computed from), not recomputed');
    return false;
  }
  log('spider', 'info', 'phase 3: pre-computing GDS scores');
  const ok = await recomputeGDS(runCypher, log, ns);
  if (ok && before !== null) scoredSignature.set(key, before);
  else scoredSignature.delete(key);
  return true;
}

function resetScoredSignatures() { scoredSignature.clear(); }

// Returns true when all three scores were written, false when it was skipped or
// any step failed (each failure is logged where it happens).
async function recomputeGDS(runCypher, log, ns = null) {
  const countResult = await runCypher(`MATCH (n:Neuron) WHERE ${livePredicate('n')} RETURN count(n) AS count`, { ns }).catch(() => [{ count: 0 }]);
  const nodeCount = countResult[0]?.count?.low ?? countResult[0]?.count ?? 0;
  if (nodeCount < 10) {
    log('spider', 'info', `skipping GDS: only ${nodeCount} neurons`);
    return false;
  }
  // Unique graph name per run so overlapping Spider runs cannot collide on a shared GDS graph.
  const graphName = `undertow-graph-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let ok = true;
  const failed = (what) => (e) => { ok = false; log('spider', 'warn', `${what} failed: ${e.message}`); };
  try {
    // Cypher projection so only this namespace's sub-graph gets scored —
    // GDS scores must not flow across namespace boundaries.
    await runCypher(`
      CALL gds.graph.project.cypher('${graphName}',
        '${GDS_NODE_QUERY}',
        '${GDS_REL_QUERY}',
        { parameters: { ns: $ns } })
    `, { ns }).catch(failed('GDS projection'));
    await runCypher(`CALL gds.pageRank.write('${graphName}', { writeProperty: 'pagerank', maxIterations: 20 })`)
      .catch(failed('PageRank'));
    await runCypher(`CALL gds.betweenness.write('${graphName}', { writeProperty: 'bridge_score' })`)
      .catch(failed('Betweenness'));
    await runCypher(`CALL gds.louvain.write('${graphName}', { writeProperty: 'community_id' })`)
      .catch(failed('Louvain'));
  } finally {
    await runCypher(`CALL gds.graph.drop('${graphName}', false)`).catch(() => {});
  }
  if (ok) log('spider', 'info', 'GDS recomputed: pagerank, bridge_score, community_id');
  return ok;
}

// A neuron is marked spidered after one pass whether or not that pass found it
// an edge. One that found none is an orphan, and the graph it failed to connect
// to keeps growing, so it gets another pass after this many days.
// Each retry that still finds no edge doubles the wait, up to
// ORPHAN_RETRY_MAX_DAYS, so a neuron that never connects costs less and less
// instead of one pass a week for ever.
const ORPHAN_RETRY_DAYS = 7;
const ORPHAN_RETRY_MAX_DAYS = 180;

/** Days an orphan waits for its next pass, after `retries` retries that found no edge. */
function orphanRetryDays(retries) {
  const r = Math.max(0, Math.floor(Number(retries) || 0));
  return Math.min(ORPHAN_RETRY_MAX_DAYS, ORPHAN_RETRY_DAYS * 2 ** Math.min(r, 10));
}

// A driver integer ({ low, high }) or a plain number, as a number.
const toNumber = (v) => Number(v?.low ?? v ?? 0) || 0;

/**
 * The next neurons for edge discovery (at most 20): those never spidered,
 * newest first, then orphans (no SYNAPSE at all) whose last pass is older
 * than their own wait (spider_retry_days; ORPHAN_RETRY_DAYS when a neuron has
 * none yet), longest-waiting first.
 */
async function findUnspidered({ runCypher, ns = null, log = () => {} }) {
  return runCypher(`
    MATCH (n:Neuron)
    WHERE ${livePredicate('n')}
    AND ((n.spidered IS NULL OR n.spidered = false)
      OR (NOT (n)-[:SYNAPSE]-()
          AND (n.spidered_at IS NULL OR n.spidered_at < datetime() - duration({days: coalesce(n.spider_retry_days, $retryDays)}))))
    RETURN n.name AS name, n.flash_summary AS flash, n.node_type AS type,
           coalesce(n.spidered, false) AS spidered, coalesce(n.spider_retries, 0) AS retries
    ORDER BY coalesce(n.spidered, false), n.spidered_at ASC, n.created_at DESC
    LIMIT 20
  `, { ns, retryDays: ORPHAN_RETRY_DAYS }).catch(err => {
    log('spider', 'error', `unspidered query failed: ${err.message}`);
    return [];
  });
}

export { findUnspidered, orphanRetryDays, ORPHAN_RETRY_DAYS, ORPHAN_RETRY_MAX_DAYS };

export { recomputeGDS, recomputeGDSIfChanged, gdsSignature, resetScoredSignatures, GDS_NODE_QUERY, GDS_REL_QUERY };

// --- Pruning ---
//
// Off by default, and switched on only by spider.pruneUnusedNeurons: true.
// The earlier switch, spider.pruneEnabled, is ignored whatever its value. It
// shipped as true while nothing counted times_surfaced, so the prune could
// never match; a config kept from then must not start removing neurons now
// that the counter is live.
//
// A neuron is pruned only when all of this holds:
//   - it is a current neuron of the graph being spidered (never the held one)
//   - tier T3_archive and base_score below pruneThreshold
//   - shown at least pruneMinSurfaced times and judged dismissed at least
//     pruneMinDismissed times
//   - never pursued (a chase or a used/useful verdict counts as a pursuit)
//   - created, and last refreshed, more than pruneMinAge days ago
//   - not shown to a session in the last 24 hours (last_shown_at, stamped by
//     Impulse with the times_surfaced count; a neuron without the stamp was
//     last shown before the stamp existed). A showing is judged only when its
//     turn ends, so one that was just shown may still be pursued. Impulse
//     keeps an unjudged showing for UNJUDGED_KEEP_MS (24 hours) and then drops
//     it, so no verdict can arrive later than that; a longer wait would let a
//     neuron that keeps being shown escape the prune for good.
//   - no other neuron links to it, and it links to fewer than 3
//   - it is not the current version of a corrected fact (no SUPERSEDES edge)
//
// Pruning archives, it does not delete: the neuron is renamed and marked
// superseded, the state every recall path already leaves out, and keeps its
// content and edges. pruned_at tells it from a corrected fact. To restore one,
// remove superseded, superseded_at and pruned_at and give it its name back.
const PRUNE_BATCH = 10;

let warnedOldPruneKey = false;

function warnIfOldPruneKey(daemonConfig, log) {
  if (warnedOldPruneKey || !daemonConfig.pruneEnabled) return;
  warnedOldPruneKey = true;
  log('spider', 'warn', 'spider.pruneEnabled is set in the config and is ignored: it no longer switches pruning on. Remove it; to prune unused neurons set spider.pruneUnusedNeurons to true.');
}

async function pruneUnused({ runCypher, ns = null, daemonConfig = {}, log = () => {} }) {
  if (ns === HELD_NAMESPACE) {
    log('spider', 'info', 'pruning skipped: held neurons are never pruned');
    return 0;
  }
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const params = {
    ns,
    threshold: daemonConfig.pruneThreshold ?? 5,
    minAge: daemonConfig.pruneMinAge ?? 30,
    minSurfaced: daemonConfig.pruneMinSurfaced ?? 5,
    minDismissed: daemonConfig.pruneMinDismissed ?? 3,
    unjudgedKeepMs: UNJUDGED_KEEP_MS,
    suffix: ` (pruned ${stamp})`,
  };
  // One statement, so a neuron pursued between "select" and "archive" cannot
  // be caught in the gap. A missing counter or date compares as null and
  // never matches.
  const pruned = await runCypher(`
    MATCH (n:Neuron)
    WHERE ${livePredicate('n')}
    AND n.tier = 'T3_archive'
    AND n.base_score < $threshold
    AND n.times_pursued = 0
    AND n.times_surfaced >= $minSurfaced
    AND n.times_dismissed >= $minDismissed
    AND n.created_at < datetime() - duration({days: $minAge})
    AND coalesce(n.last_surfaced, n.created_at) < datetime() - duration({days: $minAge})
    AND (n.last_shown_at IS NULL OR n.last_shown_at < datetime() - duration({milliseconds: $unjudgedKeepMs}))
    AND NOT ()-[:SYNAPSE]->(n)
    AND NOT (n)-[:SUPERSEDES]->()
    AND size([(n)-[:SYNAPSE]->() | 1]) < 3
    WITH n ORDER BY n.base_score ASC LIMIT ${PRUNE_BATCH}
    WITH n, n.name AS name
    SET n.name = name + $suffix, n.superseded = true,
        n.superseded_at = datetime(), n.pruned_at = datetime()
    RETURN name, n.base_score AS score
  `, params).catch(err => {
    log('spider', 'error', `prune query failed: ${err.message}`);
    return [];
  });

  for (const node of pruned) log('spider', 'info', `pruned (archived): ${node.name} (score: ${node.score})`);
  log('spider', 'info', `pruning: ${pruned.length} neurons archived`);
  return pruned.length;
}

export { pruneUnused };

// One Spider run at a time per namespace (each namespace is its own graph; null
// is the live one). Overlapping runs pick the same un-spidered neurons before
// any has marked them, pay for the same LLM calls, and race each other past the
// "no edge yet" check into duplicate edges. A run asked for while one is in
// flight is skipped, not queued: Spider picks its work from graph state, so the
// next run takes it.
//
// The lock is released when the run's promise settles. A run that never
// settles (a database or LLM call that hangs for good) would hold it for the
// life of the process, so a lock older than spider.runLockStaleMinutes is
// taken over.
//
// The trade-off: a run cannot be cancelled, so a takeover does not stop the
// earlier one. If it was only slow, not stuck, the two overlap from then on,
// with the duplicate LLM calls and edges the lock exists to prevent. The
// default is therefore far above the longest full sweep; raise it rather than
// lower it for a very large graph.
const RUN_LOCK_STALE_MINUTES = 360;
const running = new Map(); // namespace -> { startedAt } of the run in flight

async function oneAtATime(namespace, log, skipped, fn) {
  const key = namespace ?? null;
  const where = key === null ? 'the live graph' : `namespace ${key}`;
  const held = running.get(key);
  if (held) {
    const configured = Number(getDaemonConfig('spider').runLockStaleMinutes);
    const staleMinutes = configured > 0 ? configured : RUN_LOCK_STALE_MINUTES;
    const ageMinutes = (Date.now() - held.startedAt) / 60000;
    if (ageMinutes < staleMinutes) {
      log('spider', 'info', `spider run skipped: one is already running for ${where}`);
      return skipped;
    }
    log('spider', 'warn', `spider run for ${where} has not finished after ${Math.round(ageMinutes)} minutes (limit ${staleMinutes}): its lock is taken over and a new run starts. The earlier run was NOT stopped; if it is still working, the two now overlap and may create duplicate edges. Raise spider.runLockStaleMinutes if runs really take this long.`);
  }
  const mine = { startedAt: Date.now() };
  running.set(key, mine);
  try {
    return await fn();
  } finally {
    // Only this run's own lock: a run that outlived its lock must not release its successor's.
    if (running.get(key) === mine) running.delete(key);
  }
}

const daemon = {
  name: 'spider',
  type: 'downstream',
  description: 'Retroactive edge discovery, graph pruning, and GDS score pre-computation',
  defaultEnabled: true,

  /**
   * Full-graph edge discovery sweep ("blunt mode").
   * Reads every neuron's body, batches them, and asks Haiku to find genuine
   * relationships within each batch — no keyword/vector pre-filter. Multiple
   * passes (one project-grouped, N random-shuffled) so cross-project bridges
   * get a chance too.
   */
  async runFullSweep({ runCypher, callAnthropic, config, log, namespace = null }) {
    const daemonConfig = getDaemonConfig('spider');
    const batchSize = daemonConfig.sweepBatchSize || 25;
    const randomPasses = daemonConfig.sweepRandomPasses ?? 2;
    const maxEdges = daemonConfig.maxSweepEdges || 2000; // the shipped default
    const startTime = Date.now();
    const ns = namespace;

    const neurons = await runCypher(`
      MATCH (n:Neuron)
      WHERE ${livePredicate('n')}
      RETURN elementId(n) AS eid, n.name AS name, n.node_type AS type,
             n.flash_summary AS flash, n.body AS body, n.project AS project
    `, { ns }).catch(err => {
      log('spider', 'error', `sweep fetch failed: ${err.message}`);
      return [];
    });

    if (neurons.length < 2) {
      log('spider', 'info', `sweep skipped: only ${neurons.length} neurons`);
      return { mode: 'full', neurons: neurons.length, edgesCreated: 0 };
    }

    // Build the passes: one grouped by project, then `randomPasses` shuffled.
    const passes = [];
    const byProject = {};
    for (const n of neurons) {
      const p = n.project || '__untagged__';
      (byProject[p] = byProject[p] || []).push(n);
    }
    const projectPass = [];
    for (const group of Object.values(byProject)) {
      for (const b of chunk(shuffle(group), batchSize)) projectPass.push(b);
    }
    passes.push({ label: 'project', batches: projectPass });
    for (let i = 0; i < randomPasses; i++) {
      passes.push({ label: `random-${i + 1}`, batches: chunk(shuffle(neurons), batchSize) });
    }

    const totalBatches = passes.reduce((s, p) => s + p.batches.length, 0);
    log('spider', 'info', `full sweep: ${neurons.length} neurons, ${passes.length} passes, ${totalBatches} batches`);

    let edgesCreated = 0;
    let batchesDone = 0;
    let haikuCalls = 0;

    for (const pass of passes) {
      for (const batch of pass.batches) {
        if (edgesCreated >= maxEdges) {
          log('spider', 'info', `sweep hit maxSweepEdges (${maxEdges}), stopping early`);
          break;
        }
        batchesDone++;
        if (batch.length < 2) continue;

        const listing = batch.map((n, i) =>
          `[${i + 1}] (${n.type || 'note'}) "${n.name}"${n.project ? ` [project: ${n.project}]` : ''}\n` +
          `    summary: ${n.flash || '(none)'}\n` +
          `    body: ${truncate(n.body, 500)}`
        ).join('\n\n');

        let parsed = null;
        try {
          const result = await callAnthropic(resolveModel('query'),
            `You are Undertow's Spider daemon doing knowledge-graph edge discovery.

You receive a numbered list of memory neurons (knowledge units). Find pairs that share a GENUINE, SPECIFIC relationship. Ignore vague topical overlap — only connect neurons where one actually informs, causes, follows, contradicts, contains, or is required by another, or where they are tightly associated by a shared concrete subject.

Return ONLY JSON:
{ "edges": [ { "source": <number>, "target": <number>, "edge_type": "causal|temporal|elaborates|contradicts|contains|prerequisite|associative", "weight": <0.3-0.9>, "context": "<one sentence: how source relates to target>" } ] }

Be conservative. Most pairs are NOT related — an empty array is the correct answer for an unrelated batch. Never invent connections to fill the list. weight reflects confidence/strength.`,
            `Neurons in this batch:\n\n${listing}\n\nReturn the JSON now.`,
            3500
          );
          haikuCalls++;
          const text = result?.response?.content?.[0]?.text || '{}';
          const m = text.match(/\{[\s\S]*\}/);
          parsed = m ? JSON.parse(m[0]) : { edges: [] };
        } catch (e) {
          log('spider', 'warn', `sweep batch ${batchesDone} Haiku/parse failed: ${e.message}`);
          continue;
        }

        for (const edge of (parsed?.edges || [])) {
          if (edgesCreated >= maxEdges) break;
          const si = Number(edge.source), ti = Number(edge.target);
          if (!Number.isInteger(si) || !Number.isInteger(ti)) continue;
          if (si < 1 || ti < 1 || si > batch.length || ti > batch.length || si === ti) continue;
          const src = batch[si - 1], tgt = batch[ti - 1];
          if (src.eid === tgt.eid) continue;
          const edgeType = SWEEP_EDGE_TYPES.includes(edge.edge_type) ? edge.edge_type : 'associative';
          let weight = Number(edge.weight);
          if (!Number.isFinite(weight)) weight = 0.5;
          weight = Math.max(0.3, Math.min(0.9, weight));
          const context = truncate(typeof edge.context === 'string' ? edge.context : 'spider-sweep', 240);

          const res = await runCypher(`
            MATCH (a:Neuron), (b:Neuron)
            WHERE elementId(a) = $aid AND elementId(b) = $bid AND NOT (a)-[:SYNAPSE]-(b)
            CREATE (a)-[:SYNAPSE { weight: $weight, edge_type: $edgeType, context: $context,
                                   created_at: datetime(), source: 'spider-sweep' }]->(b)
            RETURN 1 AS created
          `, { aid: src.eid, bid: tgt.eid, weight, edgeType, context })
            .catch(e => { log('spider', 'warn', `sweep edge create failed: ${e.message}`); return []; });
          if (res && res.length > 0) edgesCreated++;
        }

        if (batchesDone % 10 === 0) {
          log('spider', 'info', `sweep progress: ${batchesDone}/${totalBatches} batches, ${edgesCreated} edges`);
        }
      }
      if (edgesCreated >= maxEdges) break;
    }

    log('spider', 'info', `sweep edge discovery done: ${edgesCreated} edges from ${haikuCalls} Haiku calls`);

    // Recompute GDS on the denser graph.
    if (daemonConfig.precomputeGDS) await recomputeGDS(runCypher, log, ns);

    const elapsed = Date.now() - startTime;
    log('spider', 'info', `full sweep complete in ${elapsed}ms`, {
      detail: `neurons: ${neurons.length}, batches: ${batchesDone}, haikuCalls: ${haikuCalls}, edgesCreated: ${edgesCreated}`
    });
    return { mode: 'full', neurons: neurons.length, batches: batchesDone, haikuCalls, edgesCreated, elapsed };
  },

  async run({ runCypher, callAnthropic, config, log, namespace = null }) {
    const daemonConfig = getDaemonConfig('spider');
    if (!daemonConfig.enabled) {
      log('spider', 'info', 'spider daemon disabled');
      return { processed: 0, created: 0, pruned: 0 };
    }

    const ns = namespace;
    const startTime = Date.now();
    let edgesCreated = 0;
    let neuronsPruned = 0;
    let neuronsProcessed = 0;

    // --- Phase 1: Edge Discovery ---
    log('spider', 'info', 'phase 1: edge discovery');

    const unspidered = await findUnspidered({ runCypher, ns, log });

    if (unspidered.length > 0) {
      // For each unspidered neuron, find potential connections
      for (const neuron of unspidered) {
        // True when this pass could not be completed (a failed query, no model
        // answer, an answer that does not parse): that says nothing about
        // whether the neuron has anything to connect to.
        let attemptFailed = false;
        // Find neurons with overlapping keywords that aren't already connected
        const candidates = await runCypher(`
          MATCH (source:Neuron {name: $name})
          WHERE ${livePredicate('source')}
          MATCH (candidate:Neuron)
          WHERE candidate.name <> source.name
          AND ${livePredicate('candidate')}
          AND NOT (source)-[:SYNAPSE]-(candidate)
          // Keyword overlap: split flash summaries into words and find matches
          WITH source, candidate,
               [w IN split(toLower(source.flash_summary), ' ') WHERE size(w) > 4] AS sourceWords,
               [w IN split(toLower(candidate.flash_summary), ' ') WHERE size(w) > 4] AS candWords
          WITH source, candidate, sourceWords, candWords,
               size([w IN sourceWords WHERE w IN candWords]) AS overlap
          WHERE overlap >= 2
          RETURN candidate.name AS name, candidate.flash_summary AS flash,
                 candidate.node_type AS type, overlap
          ORDER BY overlap DESC
          LIMIT 5
        `, { name: neuron.name, ns }).catch(err => {
          log('spider', 'error', `candidates query failed for ${neuron.name}: ${err.message}`);
          attemptFailed = true;
          return [];
        });

        if (candidates.length > 0) {
          // Ask Haiku to evaluate which connections are meaningful
          const evalResult = await callAnthropic(resolveModel('query'),
            `You are Undertow's spider daemon. You evaluate potential connections between neurons in a knowledge graph.

For each candidate pair, decide if a meaningful connection exists. Return JSON:
{
  "connections": [
    { "target": "neuron name", "edge_type": "associative|causal|temporal|contradicts|contains", "weight": 0.3-0.8, "context": "why connected" }
  ]
}

Only include genuinely meaningful connections. Empty array is fine.`,
            `Source neuron: "${neuron.name}" (${neuron.type}): ${neuron.flash}

Candidates:
${candidates.map(c => `- "${c.name}" (${c.type}): ${c.flash} [overlap: ${c.overlap}]`).join('\n')}

Which of these candidates should be connected to the source? Only include meaningful relationships.`
          );

          if (evalResult) {
            try {
              const text = evalResult.response.content[0]?.text || '{}';
              const jsonMatch = text.match(/\{[\s\S]*\}/);
              const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { connections: [] };
              if (!jsonMatch) attemptFailed = true; // no JSON at all is not an answer

              for (const conn of (parsed.connections || [])) {
                const maxEdges = daemonConfig.maxNewEdgesPerRun || 50;
                if (edgesCreated >= maxEdges) break;

                await runCypher(`
                  MATCH (src:Neuron {name: $src})
                  WHERE ${livePredicate('src')}
                  MATCH (tgt:Neuron {name: $tgt})
                  WHERE ${livePredicate('tgt')}
                  AND NOT (src)-[:SYNAPSE]-(tgt)
                  CREATE (src)-[:SYNAPSE {
                    weight: $weight, edge_type: $edgeType,
                    context: $context, created_at: datetime(),
                    source: 'spider'
                  }]->(tgt)
                `, {
                  ns,
                  src: neuron.name, tgt: conn.target,
                  weight: conn.weight || 0.5,
                  edgeType: conn.edge_type || 'associative',
                  context: conn.context || 'spider-discovered'
                }).catch(e => log('error', 'warn', e.message));
                edgesCreated++;
              }
            } catch {
              attemptFailed = true;
            }
          } else {
            attemptFailed = true;
          }
        }

        // Mark as spidered. A neuron that was already spidered is here as an
        // orphan retry: count it, and lengthen its wait for the next one. (If
        // this pass gave it an edge it is no longer an orphan and the wait is moot.)
        // A pass that failed is not counted: the neuron keeps the wait it had.
        const retries = neuron.spidered === true ? toNumber(neuron.retries) + (attemptFailed ? 0 : 1) : 0;
        await runCypher(
          `MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')}
           SET n.spidered = true, n.spidered_at = datetime(),
               n.spider_retries = $retries, n.spider_retry_days = $retryDays`,
          { name: neuron.name, ns, retries, retryDays: orphanRetryDays(retries) }
        ).catch(e => log('error', 'warn', e.message));
        neuronsProcessed++;
      }
    }

    log('spider', 'info', `edge discovery: ${neuronsProcessed} neurons processed, ${edgesCreated} edges created`);

    // --- Phase 2: Pruning (off unless spider.pruneUnusedNeurons is true) ---
    warnIfOldPruneKey(daemonConfig, log);
    if (daemonConfig.pruneUnusedNeurons === true) {
      neuronsPruned = await pruneUnused({ runCypher, ns, daemonConfig, log });
    }

    // --- Phase 3: GDS Score Pre-computation ---
    if (daemonConfig.precomputeGDS) {
      await recomputeGDSIfChanged(runCypher, log, ns);
    }

    const elapsed = Date.now() - startTime;
    log('spider', 'info', `spider complete in ${elapsed}ms`, {
      detail: `processed: ${neuronsProcessed}, edges: ${edgesCreated}, pruned: ${neuronsPruned}`
    });

    return { processed: neuronsProcessed, created: edgesCreated, pruned: neuronsPruned, elapsed };
  }
};

export default {
  ...daemon,
  runFullSweep: (args) => oneAtATime(args.namespace, args.log,
    { skipped: 'already running', mode: 'full', neurons: 0, edgesCreated: 0 },
    () => daemon.runFullSweep(args)),
  run: (args) => oneAtATime(args.namespace, args.log,
    { skipped: 'already running', processed: 0, created: 0, pruned: 0 },
    () => daemon.run(args)),
};
