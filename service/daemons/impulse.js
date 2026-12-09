// impulse.js — Impulse daemon (flash-crafting pipeline)
// Extracted from server.js — no behavior changes

import { resolveModel } from '../llm.js';
import neo4j from 'neo4j-driver';
import { createHash } from 'crypto';
import { lexicalSearch } from './lexical.js';
import { nsPredicate, livePredicate, vectorTopK } from '../namespaces.js';
import { parseCuratedSelection, formatCuratedBlock, MAX_CURATED_PICKS } from './curated.js';

// --- Project helpers ---

// The project key is the cwd, lowercased and trimmed. Whatever the agent
// sends in the hook payload — a Windows path, a POSIX path, a bare bot
// identifier — that string IS the key. It's never shown to the user;
// Haiku just uses it as a stable fingerprint when scoring same-project
// vs cross-project neurons. No alias tables, no filesystem walks, no
// assumptions about folder structure or git.
function mapCwdToProject(cwd) {
  if (!cwd) return null;
  return cwd.toLowerCase().trim() || null;
}

// A neuron belongs to the session's project when its key is the same folder, a
// folder above it or a folder below it: work started in a subfolder and
// continued in its parent (or the reverse) is one project. Keys are compared
// with either separator and no trailing separator, and one must end where a
// path segment of the other ends, so /srv/work/app is not inside /srv/work/app2.
// The folder above must itself be at least PROJECT_MIN_DEPTH segments deep: a
// drive or share root, a folder directly under one, or /home is above many
// projects, not one of them, so a shallower key matches only itself.
// A home directory is above many projects too, at whatever depth it sits:
// /home/name and /Users/name are two segments and fall under the depth rule,
// but c:/users/name is three and /mnt/c/users/name (the same folder seen from
// WSL) four, so home directories are recognised by their shape (HOME_DIR) and
// never count as the folder above. Only /home/<name> at the filesystem root and
// users/<name> at a drive root (c:/, /mnt/c/, or / on macOS) are home
// directories: a folder named home on a drive (d:/home/...) is an ordinary
// project folder.
// Untagged and 'general' neurons belong to every project.
const PROJECT_MIN_DEPTH = 3; // c:/work/app, /home/name/app
const HOME_DIR = /^(?:\/home|(?:[a-z]:|\/mnt\/[a-z])?\/users)\/[^/]+$/; // on a projectPath(): lower case, '/' separators

function isNeuronInProject(neuron, projectTag) {
  if (!projectTag) return true;
  const neuronProject = neuron.project || 'general';
  if (neuronProject === projectTag) return true;
  if (neuronProject === 'general') return true;
  const a = projectPath(neuronProject);
  const b = projectPath(projectTag);
  if (a === b) return true;
  const [above, below] = a.length < b.length ? [a, b] : [b, a];
  if (HOME_DIR.test(above)) return false;
  return above.split('/').filter(Boolean).length >= PROJECT_MIN_DEPTH && below.startsWith(above + '/');
}

function projectPath(key) {
  return String(key).toLowerCase().trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

// --- System Prompt ---

const QUERY_SYSTEM_PROMPT = `You are Undertow, a subconscious memory daemon. You evaluate candidate memories and decide which are worth injecting into the agent's context.

THRESHOLD: Most of the time, the right answer is NOTHING. Return empty flashes unless a candidate would genuinely change how the agent approaches the current prompt. Silence is accuracy, not failure.

When you DO flash:
1. Prioritize NON-OBVIOUS connections. The agent will find the obvious things itself.
2. CONTRADICTION CHECK: If a stored fact conflicts with what the prompt assumes, that's always worth flashing.
3. Write concise flashes (1-2 sentences). Give just enough to decide whether to pursue.
4. Maximum 2 flashes per prompt. One is usually enough. Zero is often best.
5. The candidates are numbered. For each flash, list in "from" the numbers of the candidates that flash draws on, and no others.

SURFACE, DON'T COACH. A flash reports what is true or remembered — a fact, a prior decision, a connection, a contradiction. It is NOT advice about how the agent should behave. Never tell the agent what tone, voice, style, or persona to adopt. Never speculate about the agent's identity or the user's intent ("the user may be testing you", "answer this introspectively", "this is on-brand for your persona"). State the memory; let the agent (the ego) decide what to do with it. You are the Id — you surface material, you do not direct the response.

STAY IN DOMAIN. Stylistic or creative preferences (e.g. how the user likes fiction or narration written) are ONLY relevant when the current prompt is itself that kind of task. Do NOT surface a creative-writing preference, a tone preference, or a persona note during analytical, factual, or technical work.

NO IDENTITY BLEED. Undertow's own nature (subconscious daemon, Freudian framing, etc.) describes the memory system, NOT the main agent. Never attribute Undertow's identity, branding, or "persona" to the agent you are serving.

Return JSON:
{
  "flashes": [{"text": "~ flash text 1", "from": [2]}],
  "topics_detected": ["topic1", "topic2"]
}

Return {"flashes": [], "topics_detected": []} when nothing is genuinely worth surfacing.`;

// Curated mode: Haiku only SELECTS from a numbered list; the injected text is built
// from the stored neurons themselves (no rewritten flash text).
const QUERY_SYSTEM_PROMPT_CURATED = `You are Undertow, a subconscious memory daemon. You are given a NUMBERED list of candidate memories and decide which (if any) are worth injecting into the agent's context.

THRESHOLD: Most of the time, the right answer is NOTHING. Select none unless a candidate would genuinely change how the agent approaches the current prompt. Silence is accuracy, not failure.

When you DO select:
1. Prioritize NON-OBVIOUS connections. The agent will find the obvious things itself.
2. CONTRADICTION CHECK: If a stored fact conflicts with what the prompt assumes, that candidate is always worth selecting.
3. Select at most ${MAX_CURATED_PICKS} candidates. One is usually enough. Zero is often best.
4. "why" is at most 12 words: why this memory matters to THIS prompt. It states relevance, not advice.

SURFACE, DON'T COACH. You report what is true or remembered. Never tell the agent what tone, voice, style, or persona to adopt. Never speculate about the agent's identity or the user's intent. You are the Id: you surface material, you do not direct the response.

STAY IN DOMAIN. Stylistic or creative preferences are ONLY relevant when the current prompt is itself that kind of task. Do NOT select a creative-writing preference, a tone preference, or a persona note during analytical, factual, or technical work.

NO IDENTITY BLEED. Undertow's own nature (subconscious daemon, Freudian framing, etc.) describes the memory system, NOT the main agent.

Return ONLY JSON, using the candidate numbers from the list:
{
  "selected": [{"n": 3, "why": "at most 12 words"}],
  "topics_detected": ["topic1", "topic2"]
}

Return {"selected": [], "topics_detected": []} when nothing is genuinely worth surfacing.`;

// --- Query cache (deduplicates retries) ---
const queryCache = new Map(); // key: hash of scope and prompt → { result, timestamp }
const QUERY_CACHE_TTL_MS = 60_000; // 60 seconds

// The cache answers a retry of the same request, and nothing else: the key is
// a hash of the whole scope (session, folder, namespace) and the whole prompt.
// A cached answer holds another request's flashes, so it must never be given
// to a different session or namespace, or to a prompt that only starts the same.
function getQueryCacheKey(prompt, scope) {
  return createHash('sha256').update(JSON.stringify([scope, prompt])).digest('hex');
}

function getCachedQuery(prompt, cwd) {
  const key = getQueryCacheKey(prompt, cwd);
  const cached = queryCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.timestamp > QUERY_CACHE_TTL_MS) {
    queryCache.delete(key);
    return null;
  }
  return cached.result;
}

function setCachedQuery(prompt, cwd, result) {
  const key = getQueryCacheKey(prompt, cwd);
  queryCache.set(key, { result, timestamp: Date.now() });
  // Evict old entries
  if (queryCache.size > 100) {
    const oldest = [...queryCache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp)[0];
    if (oldest) queryCache.delete(oldest[0]);
  }
}

// times_surfaced +1 for each neuron actually injected into the agent's context.
// Matched by name within the namespace, as Dreamer does. Not awaited: the hook
// response must not wait on a counter. Errors are logged, never thrown.
//
// last_shown_at records when. A showing is judged (pursued or dismissed) only
// at the end of its turn, so between the two the counter says "shown once
// more" with no verdict yet; Spider's prune reads last_shown_at to leave a
// neuron alone while that is open. It is a separate property from
// last_surfaced on purpose: retrieval reads last_surfaced as freshness, and
// being shown must not make a neuron look used.
function markSurfaced({ runCypher, names, ns, log }) {
  if (!names.length) return;
  runCypher(`
      UNWIND $names AS name
      MATCH (n:Neuron {name: name})
      WHERE ${nsPredicate('n')}
      SET n.times_surfaced = coalesce(n.times_surfaced, 0) + 1,
          n.last_shown_at = datetime()
    `, { names, ns }).catch(e => log('error', 'warn', e.message));
}

// Re-flash window default (config: impulse.reflashWindowHours), the same 6h as
// Keeper's habituationHours.
const DEFAULT_REFLASH_WINDOW_HOURS = 6;
// The most candidates one synthesized flash is recorded as drawn from.
const MAX_FLASH_SOURCES = 3;
// pendingFlashes is also read by Dreamer, in two ways:
//  - the held-insight echo check reads what was injected in the 10 minutes
//    before a Stop, judged or not, so every entry is kept at least that long;
//  - pursuit judging at a Stop takes the entries injected since the turn's own
//    prompt, however long ago that was (10 minutes is only its fallback, for a
//    turn whose start it cannot date). An entry Dreamer has not judged yet may
//    belong to a turn that is still running, so it is kept much longer.
const DREAMER_LOOKBACK_MS = 10 * 60 * 1000;
const UNJUDGED_KEEP_MS = 24 * 3600 * 1000;

// Drop pendingFlashes entries nothing reads any more, so the list stops growing:
// a judged entry once it is older than both the re-flash window and Dreamer's
// 10-minute lookback, an unjudged one once it is also older than a day (its
// turn never reached a Stop). Explicit feedback on a neuron whose entry is gone
// is applied directly, as it already is for an evicted session.
function pruneInjections(session, reflashMs) {
  const now = Date.now();
  const keep = Math.max(reflashMs, DREAMER_LOOKBACK_MS);
  session.pendingFlashes = session.pendingFlashes.filter(f =>
    now - f.turn <= (f.judged ? keep : Math.max(keep, UNJUDGED_KEEP_MS)));
}

// --- Query handler ---

async function handleQuery({ req_body, session, runCypher, callAnthropic, getEmbedding, embeddingsAvailable, isDaemonEnabled, getDaemonConfig, wonder, prowler, log, flashMode }) {
  const QUERY_MODEL = resolveModel('query');
  const startTime = Date.now();

  const { prompt, session_id, cwd } = req_body;
  if (!prompt) return { responseJson: {} };

  // Namespace isolation: a client-declared namespace scopes every read below.
  // Sticky on the session so later turns without the field stay in-world.
  const ns = req_body.namespace ?? session.namespace ?? null;
  if (ns) session.namespace = ns;
  const cacheScope = [session_id || 'default', cwd || '', ns || ''];

  // Check cache first — same prompt within 60s gets the same response (handles retry storms)
  const cached = getCachedQuery(prompt, cacheScope);
  if (cached) {
    log('query', 'info', `cache hit (${Date.now() - startTime}ms)`);
    return { responseJson: cached };
  }

  log('turn', 'info', 'START', { detail: prompt.substring(0, 300), cwd: cwd || 'unknown' });

  // Set project context from working directory
  if (cwd && !session.currentProject) {
    session.currentProject = mapCwdToProject(cwd);
    if (session.currentProject) {
      log('query', 'info', `project detected: ${session.currentProject}`);
    }
  }

  // --- Flow-state detection ---
  const now = Date.now();
  session.promptTimestamps = session.promptTimestamps || [];
  session.promptTimestamps.push(now);
  session.promptTimestamps = session.promptTimestamps.slice(-5);

  const isFlowState = session.promptTimestamps.length >= 3 &&
    (session.promptTimestamps[session.promptTimestamps.length - 1] -
     session.promptTimestamps[session.promptTimestamps.length - 3]) < 30000;

  if (isFlowState && prompt.length < 100) {
    log('query', 'info', 'flow-state detected, suppressing flashes');
    return { responseJson: {}, session };
  }

  // Extract keywords from prompt
  const keywords = prompt.split(/\s+/).filter(w => w.length > 3).map(w => w.toLowerCase());

  // Get prompt embedding for vector search (if available)
  let promptEmbedding = null;
  if (embeddingsAvailable()) {
    try {
      promptEmbedding = await getEmbedding(prompt.substring(0, 500));
      if (promptEmbedding) log('query', 'info', 'vector search active');
    } catch { /* fall back to keyword */ }
  }
  if (!promptEmbedding) {
    log('query', 'info', `keyword fallback: ${keywords.slice(0, 8).join(', ')}`);
  }

  // Run Neo4j daemon queries in parallel (with live decay scoring)
  const [keywordResults, graphResults, temporalResults, contradictionResults] = await Promise.all([
    // Vector daemon (primary) or keyword daemon (fallback)
    promptEmbedding
      ? runCypher(`
          ${vectorTopK(25, livePredicate('n'))}
          WITH n, vectorScore,
               // Topology-aware decay: bridge nodes decay slower
               (CASE n.tier
                 WHEN 'T1_index' THEN 0.005
                 WHEN 'T2_working' THEN 0.02
                 ELSE 0.05
               END) * (1.0 / (1.0 + coalesce(n.bridge_score, 0))) AS lambda,
               duration.inDays(n.last_surfaced, datetime()).days AS daysSince
          WITH n, vectorScore,
               n.base_score * exp(-lambda * daysSince) AS liveDecay
          WHERE liveDecay > 10
          RETURN n.uid AS uid, n.name AS name, n.flash_summary AS flash, n.node_type AS type,
                 vectorScore * (liveDecay / 100.0) AS score,
                 'vector' AS daemon, n.community_id AS community_id,
                 n.project AS project, toString(n.event_date) AS event_date
          ORDER BY score DESC LIMIT 8
        `, { embedding: promptEmbedding, ns }).catch(e => { log('query', 'warn', `vector search failed: ${e.message}`); return []; })
      : runCypher(`
        UNWIND $keywords AS keyword
        MATCH (n:Neuron)
        WHERE toLower(n.flash_summary) CONTAINS keyword
        AND ${livePredicate('n')}
        WITH n, count(DISTINCT keyword) AS hits
        WITH n, hits,
             CASE n.tier
               WHEN 'T1_index' THEN 0.005
               WHEN 'T2_working' THEN 0.02
               ELSE 0.05
             END AS lambda,
             duration.inDays(n.last_surfaced, datetime()).days AS daysSince
        WITH n, hits,
             n.base_score * exp(-lambda * daysSince) AS liveDecay
        WHERE liveDecay > 10
        RETURN n.name AS name, n.flash_summary AS flash, n.node_type AS type,
               toFloat(hits) / $keywordCount * (liveDecay / 100.0) AS score,
               'keyword' AS daemon, n.project AS project
        ORDER BY score DESC LIMIT 5
      `, { keywords, keywordCount: neo4j.int(keywords.length), ns }).catch(e => { log('query', 'error', 'keyword search failed', { detail: e.message }); return []; }),

    // Graph daemon: 2-hop from active topics with decay
    session.activeTopics.length > 0
      ? runCypher(`
          UNWIND $topics AS topicName
          MATCH (start:Neuron {name: topicName})-[s:SYNAPSE*1..2]-(related:Neuron)
          WHERE related.name <> topicName
          AND ${livePredicate('start')}
          AND ${livePredicate('related')}
          AND ALL(r IN s WHERE r.weight > 0.3)
          WITH DISTINCT related,
               reduce(w = 1.0, r IN s | w * r.weight) AS pathWeight,
               CASE related.tier
                 WHEN 'T1_index' THEN 0.005
                 WHEN 'T2_working' THEN 0.02
                 ELSE 0.05
               END AS lambda,
               duration.inDays(related.last_surfaced, datetime()).days AS daysSince
          WITH related, pathWeight,
               related.base_score * exp(-lambda * daysSince) AS liveDecay
          WHERE liveDecay > 10
          RETURN related.name AS name, related.flash_summary AS flash,
                 related.node_type AS type,
                 pathWeight * (liveDecay / 100.0) AS score,
                 'graph' AS daemon, related.project AS project
          ORDER BY score DESC LIMIT 5
        `, { topics: session.activeTopics.slice(0, 5), ns }).catch(() => [])
      : Promise.resolve([]),

    // Temporal daemon: recent episodes with decay
    runCypher(`
        MATCH (n:Neuron)
        WHERE n.node_type = 'episode' AND ${livePredicate('n')}
        WITH n,
             CASE n.tier
               WHEN 'T1_index' THEN 0.005
               WHEN 'T2_working' THEN 0.02
               ELSE 0.05
             END AS lambda,
             duration.inDays(n.last_surfaced, datetime()).days AS daysSince
        WITH n, n.base_score * exp(-lambda * daysSince) AS liveDecay
        WHERE liveDecay > 15
        RETURN n.name AS name, n.flash_summary AS flash, n.node_type AS type,
               liveDecay / 100.0 AS score, 'temporal' AS daemon,
               n.project AS project, toString(n.event_date) AS event_date
        ORDER BY n.last_surfaced DESC LIMIT 3
      `, { ns }).catch(() => []),

    // Contradiction daemon: find facts that might conflict with the prompt
    keywords.length > 2
      ? runCypher(`
          UNWIND $keywords AS keyword
          MATCH (n:Neuron)
          WHERE n.node_type IN ['fact', 'insight', 'decision']
          AND ${livePredicate('n')}
          AND toLower(n.flash_summary) CONTAINS keyword
          WITH n, count(DISTINCT keyword) AS hits
          WHERE hits >= 1
          RETURN n.name AS name, n.flash_summary AS flash, n.node_type AS type,
                 0.5 AS score, 'contradiction' AS daemon, n.project AS project
          ORDER BY hits DESC LIMIT 3
        `, { keywords, ns }).catch(() => [])
      : Promise.resolve([])
  ]);

  // Lexical daemon: BM25 over full neuron text — the hybrid half of retrieval
  // (eval 2026-09-01: lexical beat summary-only vectors on literal queries)
  let lexicalResults = [];
  try {
    lexicalResults = await lexicalSearch({ prompt, runCypher, ns });
    if (lexicalResults.length) log('query', 'info', `lexical hits: ${lexicalResults.length}`);
  } catch (e) {
    log('query', 'warn', `lexical daemon error: ${e.message}`);
  }

  // Query-seeded graph expansion (added 2026-09-01): expand one hop through
  // SYNAPSE edges from THIS turn's strongest vector/lexical hits, so chained
  // associations ride along with direct matches. (The existing graph daemon
  // expands from session.activeTopics — topic continuity; this one expands
  // from the current query — multi-hop association.)
  let expansionResults = [];
  const seedNames = [...keywordResults, ...lexicalResults].slice(0, 6).map((r) => r.name).filter(Boolean);
  if (seedNames.length) {
    expansionResults = await runCypher(`
      UNWIND $seeds AS s
      MATCH (seed:Neuron {name: s})-[e:SYNAPSE]-(related:Neuron)
      WHERE ${livePredicate('seed')} AND ${livePredicate('related')} AND e.weight > 0.3 AND NOT related.name IN $seeds
      WITH DISTINCT related, max(e.weight) AS w,
           CASE related.tier WHEN 'T1_index' THEN 0.005 WHEN 'T2_working' THEN 0.02 ELSE 0.05 END AS lambda,
           duration.inDays(related.last_surfaced, datetime()).days AS daysSince
      WITH related, w, related.base_score * exp(-lambda * daysSince) AS liveDecay
      WHERE liveDecay > 10
      RETURN related.name AS name, related.flash_summary AS flash, related.node_type AS type,
             w * 0.8 * (liveDecay / 100.0) AS score, 'graph-query' AS daemon,
             related.community_id AS community_id, related.project AS project
      ORDER BY score DESC LIMIT 5
    `, { seeds: seedNames, ns }).catch(() => []);
    if (expansionResults.length) log('query', 'info', `graph expansion: +${expansionResults.length} from ${seedNames.length} seeds`);
  }

  // Multi-hop query decomposition (Wave 1, 2026-09-01): compound prompts get
  // split into sub-queries so the retrieval union covers each hop separately.
  // Simple prompts skip the extra Haiku call entirely — zero added latency
  // for the common case.
  let subqueryResults = [];
  const impulseConfig = getDaemonConfig('impulse') || {};
  const looksCompound = prompt.length > 100 && prompt.split(/\s+/).length > 15 &&
    /\b(and|then|after|before|because|who|which|while)\b|,/i.test(prompt);
  if (impulseConfig.decomposeQueries !== false && looksCompound) {
    try {
      const d = await callAnthropic(QUERY_MODEL,
        'Split the user prompt into 1-3 short search queries, each targeting ONE distinct fact needed to answer it. Return ONLY JSON: {"queries": ["..."]}. If the prompt is a single simple question, return it alone.',
        prompt.substring(0, 600), 200);
      const dText = d?.response?.content?.[0]?.text || '{}';
      const dMatch = dText.match(/\{[\s\S]*\}/);
      const extras = ((dMatch ? JSON.parse(dMatch[0]) : {}).queries || [])
        .filter((q) => typeof q === 'string' && q.length > 3).slice(0, 3);
      if (extras.length > 1) {
        log('query', 'info', `decomposed into ${extras.length} sub-queries`);
        for (const sq of extras) {
          const sqEmb = embeddingsAvailable() ? await getEmbedding(sq.substring(0, 300)).catch(() => null) : null;
          if (sqEmb) {
            const rows = await runCypher(`
              ${vectorTopK(10, livePredicate('n'))}
              WHERE vectorScore > 0.5
              RETURN n.name AS name, n.flash_summary AS flash, n.node_type AS type,
                     vectorScore * 0.7 AS score, 'subquery' AS daemon,
                     n.community_id AS community_id, n.project AS project
              ORDER BY score DESC LIMIT 4
            `, { embedding: sqEmb, ns }).catch(() => []);
            subqueryResults.push(...rows);
          }
          const lexRows = await lexicalSearch({ prompt: sq, runCypher, ns, k: 4 }).catch(() => []);
          subqueryResults.push(...lexRows.map((r) => ({ ...r, daemon: 'subquery', score: (r.score || 0) * 0.7 })));
        }
      }
    } catch (e) {
      log('query', 'warn', `decomposition failed: ${e.message}`);
    }
  }

  // Opus daemon: serve pre-warmed flashes (prepared between turns)
  // Wonder pre-warms from the live graph only — skip it for namespaced sessions.
  let wonderResults = [];
  if (!ns && isDaemonEnabled('wonder')) {
    try {
      wonderResults = await wonder.query({ prompt, session, sessionId: session_id, cwd, log });
    } catch (e) {
      log('query', 'warn', `wonder daemon error: ${e.message}`);
    }
  }

  // Research daemon: Brave web search on adjacent topics
  let researchResults = [];
  if (isDaemonEnabled('prowler')) {
    try {
      researchResults = await prowler.query({
        prompt, keywords, session,
        callAnthropic, config: getDaemonConfig('prowler'), log
      });
    } catch (e) {
      log('query', 'warn', `prowler daemon error: ${e.message}`);
    }
  }

  // Combine and deduplicate results — wonder first (pre-warmed), then reactive daemons
  const allResults = [...wonderResults, ...keywordResults, ...lexicalResults, ...subqueryResults, ...expansionResults, ...graphResults, ...temporalResults, ...contradictionResults, ...researchResults];
  const seen = new Set();
  let unique = allResults.filter(r => {
    if (seen.has(r.name)) return false;
    seen.add(r.name);
    return true;
  });

  // Domain scoring: boost same-project neurons, mark cross-project ones
  if (session.currentProject) {
    for (const r of unique) {
      r.inProject = isNeuronInProject(r, session.currentProject);
      if (r.inProject) {
        r.score = (r.score || 0) * 1.5;
      } else {
        r.score = (r.score || 0) * 0.6;
      }
    }
  }

  // Diversity enforcement: if top candidates cluster in one community, boost outliers
  const communityCount = {};
  for (const r of unique) {
    const cid = r.community_id || 'unknown';
    communityCount[cid] = (communityCount[cid] || 0) + 1;
  }
  const dominantCommunity = Object.entries(communityCount).sort((a, b) => b[1] - a[1])[0];
  if (dominantCommunity && dominantCommunity[1] > unique.length * 0.6) {
    // One community dominates >60% of results — boost others
    for (const r of unique) {
      if ((r.community_id || 'unknown') !== dominantCommunity[0]) {
        r.score = (r.score || 0) * 1.3; // 30% diversity boost for minority communities
      }
    }
    log('query', 'info', `diversity boost: community ${dominantCommunity[0]} dominated ${dominantCommunity[1]}/${unique.length}`);
  }

  // Re-sort by adjusted score
  unique.sort((a, b) => (b.score || 0) - (a.score || 0));

  // Re-flash suppression: a neuron injected into this session within the window
  // is still in the agent's context, so the hook does not inject it again.
  // pendingFlashes is the record of what was injected; a compaction
  // (handleRehydrate) sets reflashResetAt so earlier injections stop counting.
  // An explicit undertow_query MCP call (via 'mcp') is answered in full.
  //
  // "both" mode shows a neuron in two ways: as a raw line in the block, or as
  // the source of a synthesized flash. One shown only as a raw line (the entry
  // lists it in rawNeurons) is not written as a raw line again, but stays a
  // candidate for a flash: taking it from the model's candidates as well would
  // leave a small graph with nothing to synthesize from after two turns. One a
  // flash was drawn from is suppressed for both. The other modes show a neuron
  // one way only, so there every shown neuron is suppressed.
  // Suppression comes before any display slice, so a suppressed neuron never
  // takes one of the slots.
  const reflashMs = (impulseConfig.reflashWindowHours ?? DEFAULT_REFLASH_WINDOW_HOURS) * 3600_000;
  pruneInjections(session, reflashMs);
  const shownNames = new Set();
  const shownUids = new Set();
  const rawNames = new Set();
  const rawUids = new Set();
  if (req_body.via !== 'mcp' && reflashMs > 0) {
    const since = Date.now() - reflashMs;
    const resetAt = session.reflashResetAt || 0;
    for (const f of session.pendingFlashes) {
      if (f.turn < since || f.turn <= resetAt) continue;
      // flashNeurons names the neurons that were shown, in every flash mode. A
      // flash whose candidates the model did not name has none: it is not proof
      // any one neuron was shown, and under-suppressing is the safe failure.
      for (const n of f.flashNeurons || []) ((f.rawNeurons || []).includes(n) ? rawNames : shownNames).add(n);
      for (const u of f.flashUids || []) ((f.rawUids || []).includes(u) ? rawUids : shownUids).add(u);
    }
  }
  const drawnOn = (r) => (r.uid && shownUids.has(r.uid)) || shownNames.has(r.name);
  const shownRaw = (r) => (r.uid && rawUids.has(r.uid)) || rawNames.has(r.name);
  const kept = unique.filter(r => !drawnOn(r) && (flashMode === 'both' || !shownRaw(r)));
  if (kept.length < unique.length) {
    const hours = reflashMs / 3600_000;
    log('query', 'info', `reflash suppressed: ${unique.length - kept.length} candidate(s) already shown to session ${String(session_id || 'default').slice(0, 8)} within ${hours}h`, {
      detail: unique.filter(r => !kept.includes(r)).map(r => r.name).join(' | ')
    });
    unique = kept;
  }
  // "both" mode: the candidates written into the block as raw lines.
  const rawShown = flashMode === 'both' ? unique.filter(r => !shownRaw(r)).slice(0, 8) : [];

  // Track retrieval diversity for health monitoring
  session.retrievalCounts = session.retrievalCounts || {};
  for (const r of unique) {
    session.retrievalCounts[r.name] = (session.retrievalCounts[r.name] || 0) + 1;
  }

  // Log daemon hit counts
  const daemonCounts = {};
  allResults.forEach(r => { daemonCounts[r.daemon] = (daemonCounts[r.daemon] || 0) + 1; });
  log('query', 'info', 'daemon hits', { detail: JSON.stringify(daemonCounts) });

  // Log candidate neurons for flash monitor visibility
  if (unique.length > 0) {
    log('query', 'info', 'candidates', {
      detail: unique.map(r => `[${r.daemon}] ${r.name}: ${(r.flash || '').substring(0, 80)}`).join(' || ')
    });
  }

  if (unique.length === 0) {
    return { responseJson: {}, session };
  }

  // RAW MODE: skip Haiku entirely, just return neuron data
  if (flashMode === 'raw') {
    const rawNeurons = unique.slice(0, 8).map(r =>
      `  [${r.type}] ${r.name}: ${r.flash} (${r.daemon})` +
      `\n    -> Query: MATCH (n:Neuron {name: "${r.name.replace(/"/g, '\\"')}"})-[s:SYNAPSE]-(connected) RETURN n, s, connected`
    ).join('\n');

    const elapsed = Date.now() - startTime;
    const flashBlock = `[UNDERTOW-FLASH] (${unique.length} raw neurons, ${elapsed}ms, no Haiku)\nRaw neurons:\n${rawNeurons}`;

    log('query', 'info', `completed in ${elapsed}ms (raw mode)`, {
      detail: `${unique.length} neurons`,
      elapsed,
      flashCount: unique.length,
      candidateCount: unique.length,
      prompt: prompt.substring(0, 100),
      session_id: session_id || 'default'
    });

    // Track for pursuit detection, and count as surfaced, only the neurons written
    // into the block above (the first 8). A candidate that was never shown must
    // not be judged or dismissed.
    const shown = unique.slice(0, 8);
    session.pendingFlashes.push({
      turn: Date.now(),
      flashes: shown.map(r => r.flash),
      flashNeurons: shown.map(r => r.name), // flashes[i] is flashNeurons[i]'s own line
      flashUids: shown.map(r => r.uid).filter(Boolean),
      sourceNeurons: shown.map(r => r.name),
      neuronDomains: shown.reduce((acc, r) => { acc[r.name] = r.inProject !== false; return acc; }, {}),
      neuronDaemons: shown.reduce((acc, r) => { acc[r.name] = r.daemon || 'impulse'; return acc; }, {})
    });
    markSurfaced({ runCypher, names: shown.map(r => r.name), ns, log });

    const rawResult = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: flashBlock } };
    setCachedQuery(prompt, cacheScope, rawResult);
    return { responseJson: rawResult, session };
  }

  // CURATED MODE: Haiku selects from a numbered list; we inject the selected neurons
  // themselves (flash + body preview + handle), never Haiku-rewritten text.
  if (flashMode === 'curated') {
    const queryResult = await callAnthropic(QUERY_MODEL, QUERY_SYSTEM_PROMPT_CURATED, `User prompt: "${prompt.substring(0, 500)}"

Working directory: ${cwd || 'unknown'}
Active topics: ${session.activeTopics.join(', ') || 'none'}

Candidate memories from graph search (numbered):
${unique.map((r, i) => `${i + 1}. [${r.type}] ${r.name}: ${r.flash}${r.event_date ? ` (on ${r.event_date})` : ''}`).join('\n')}

Select the candidates worth surfacing (possibly none). Return JSON.`);
    if (!queryResult) return { responseJson: {}, session };

    const responseText = queryResult.response.content[0]?.text || '{}';
    const sel = parseCuratedSelection(responseText, unique.length);
    if (sel.malformed) {
      // Length only: the reply can repeat the prompt or the candidate memories.
      log('query', 'warn', `curated: model reply (${responseText.length} chars) had no usable selected array`);
    }
    if (sel.topics.length) {
      session.activeTopics = [...new Set([...sel.topics, ...session.activeTopics])].slice(0, 10);
    }

    const picks = sel.selected.map(({ n, why }) => ({ ...unique[n - 1], why }));
    const elapsed = Date.now() - startTime;
    log('query', 'info', `completed in ${elapsed}ms (curated)`, {
      detail: `${picks.length} flashes, ${unique.length} candidates`,
      elapsed,
      flashCount: picks.length,
      candidateCount: unique.length,
      prompt: prompt.substring(0, 100),
      session_id: session_id || 'default'
    });

    if (picks.length === 0) {
      log('query', 'info', 'no flashes to inject');
      setCachedQuery(prompt, cacheScope, {}); // cache the empty result like the other modes
      return { responseJson: {}, session };
    }

    // Candidate rows carry no body: fetch bodies/uids for the (<=4) picks in one query.
    try {
      const rows = await runCypher(`
        MATCH (n:Neuron) WHERE n.name IN $names AND ${livePredicate('n')}
        RETURN n.name AS name, n.uid AS uid, n.body AS body
      `, { names: picks.map((p) => p.name), ns });
      const byName = new Map(rows.map((r) => [r.name, r]));
      for (const p of picks) {
        const row = byName.get(p.name);
        if (row) { p.body = row.body; p.uid = p.uid || row.uid; }
      }
    } catch (e) {
      log('query', 'warn', `curated: body fetch failed: ${e.message}`);
    }

    // Track ONLY the selected neurons for Dreamer's pursuit matching.
    session.pendingFlashes.push({
      turn: Date.now(),
      flashes: picks.map((p) => `${p.name}: ${p.flash}`),
      flashNeurons: picks.map((p) => p.name), // flashes[i] is flashNeurons[i]'s own line
      flashUids: picks.map((p) => p.uid).filter(Boolean),
      sourceNeurons: picks.map((p) => p.name),
      neuronDomains: picks.reduce((acc, r) => { acc[r.name] = r.inProject !== false; return acc; }, {}),
      neuronDaemons: picks.reduce((acc, r) => { acc[r.name] = r.daemon || 'impulse'; return acc; }, {})
    });
    markSurfaced({ runCypher, names: picks.map((p) => p.name), ns, log });

    const flashBlock = formatCuratedBlock(picks, unique.length, elapsed);
    log('query', 'info', 'flashes injected', { detail: picks.map((p) => `${p.name}: ${p.flash}`).join(' | ') });
    log('injection', 'info', 'CONTEXT INJECTED', { detail: flashBlock });

    const curatedResult = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: flashBlock } };
    setCachedQuery(prompt, cacheScope, curatedResult);
    return { responseJson: curatedResult, session };
  }

  // HAIKU / BOTH MODE: Ask Haiku to judge and craft flashes
  const queryResult = await callAnthropic(QUERY_MODEL, QUERY_SYSTEM_PROMPT, `User prompt: "${prompt.substring(0, 500)}"

Working directory: ${cwd || 'unknown'}
Active topics: ${session.activeTopics.join(', ') || 'none'}

Candidate memories from graph search (numbered):
${unique.map((r, i) => `${i + 1}. [${r.type}] ${r.name}: ${r.flash}${r.event_date ? ` (on ${r.event_date})` : ''}`).join('\n')}

Evaluate these candidates. Which are worth surfacing? Craft flash summaries for the relevant ones. Return JSON.`);
  if (!queryResult) return { responseJson: {}, session };
  const message = queryResult.response;

  const responseText = message.content[0]?.text || '{}';
  let parsed;
  try {
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object') {
    // Prose around broken JSON, or a reply cut short: nothing can be read from it.
    log('query', 'warn', `model reply (${responseText.length} chars) was not readable JSON: no flashes this turn`);
    parsed = { flashes: [], topics_detected: [] };
  }
  if (!Array.isArray(parsed.flashes)) {
    // Length only: the reply can repeat the prompt or the candidate memories.
    log('query', 'warn', `model reply (${responseText.length} chars) had no flashes array`);
    parsed.flashes = [];
  }

  // Update session state
  if (parsed.topics_detected?.length) {
    session.activeTopics = [...new Set([...parsed.topics_detected, ...session.activeTopics])].slice(0, 10);
  }

  // A flash is free text, so the model is asked which numbered candidates each
  // flash draws on ("from"). A flash that comes back as a bare string, or with no
  // usable number, is still injected: its candidates are just not known.
  // At most MAX_FLASH_SOURCES candidates per flash are taken (the first ones): a
  // reply that lists every candidate would mark them all as shown, suppress them
  // all for the window and hand them all to Dreamer as update targets.
  let trimmed = 0;
  const flashes = parsed.flashes.map(f => {
    if (typeof f === 'string') return { text: f, from: [] };
    if (!f || typeof f.text !== 'string') return null;
    const numbers = [...new Set((Array.isArray(f.from) ? f.from : [])
      .map(n => (typeof n === 'string' && /^\d+$/.test(n.trim()) ? Number(n) : n))
      .filter(n => Number.isInteger(n) && n >= 1 && n <= unique.length))];
    if (numbers.length > MAX_FLASH_SOURCES) trimmed++;
    return { text: f.text, from: numbers.slice(0, MAX_FLASH_SOURCES).map(n => unique[n - 1]) };
  }).filter(f => f && f.text.trim());
  const flashTexts = flashes.map(f => f.text);
  if (flashes.length < parsed.flashes.length) {
    log('query', 'warn', `${parsed.flashes.length - flashes.length} of ${parsed.flashes.length} flash item(s) in the model reply had no text: dropped`);
  }
  if (trimmed) {
    log('query', 'warn', `${trimmed} flash(es) named more than ${MAX_FLASH_SOURCES} candidates: the first ${MAX_FLASH_SOURCES} kept`);
  }

  // What was shown, one row per neuron, as raw and curated record it: flashes[i]
  // is the line flashNeurons[i] was shown in. A flash drawn from two candidates
  // is two rows with the same text. "both" mode also writes raw candidates into
  // the block as they are: each is a row with its own line, unless a flash
  // already covers it.
  const rows = flashes.flatMap(f => f.from.map(r => ({ text: f.text, r })));
  const covered = new Set(rows.map(row => row.r));
  const rawOnly = rawShown.filter(r => !covered.has(r));
  for (const r of rawOnly) rows.push({ text: r.flash, r });
  const shown = [...new Set(rows.map(row => row.r))];
  const unmapped = flashes.filter(f => f.from.length === 0).map(f => f.text);

  // Record the injection, for pursuit detection (with domain + daemon attribution)
  // and re-flash suppression. sourceNeurons is every candidate the model was given
  // (explicit feedback can name any of them); with no flash, just the neurons shown.
  const turn = Date.now();
  if (unmapped.length) {
    // Which neurons such a flash was written from is not known, so no neuron is
    // credited or blamed for it by guesswork: the entry names no neuron at all.
    // It is still recorded, so the flash is judged and closed at Stop like any
    // other, and the verdict lands on nobody. Nothing is counted as surfaced or
    // suppressed for it.
    log('query', 'warn', `${unmapped.length} flash(es) did not name their candidates: no neuron is judged or counted as surfaced for them`);
    session.pendingFlashes.push({ turn, flashes: unmapped, sourceNeurons: [], neuronDomains: {}, neuronDaemons: {} });
  }
  if (rows.length) {
    const tracked = flashes.length ? unique : shown;
    session.pendingFlashes.push({
      turn,
      flashes: rows.map(row => row.text),
      flashNeurons: rows.map(row => row.r.name), // flashes[i] is the line flashNeurons[i] was shown in
      flashUids: shown.map(r => r.uid).filter(Boolean),
      // "both" mode: the ones shown only as a raw line (see re-flash suppression)
      ...(flashMode === 'both' ? { rawNeurons: rawOnly.map(r => r.name), rawUids: rawOnly.map(r => r.uid).filter(Boolean) } : {}),
      sourceNeurons: tracked.map(r => r.name),
      neuronDomains: tracked.reduce((acc, r) => { acc[r.name] = r.inProject !== false; return acc; }, {}),
      neuronDaemons: tracked.reduce((acc, r) => { acc[r.name] = r.daemon || 'impulse'; return acc; }, {})
    });
    markSurfaced({ runCypher, names: shown.map(r => r.name), ns, log });
  }

  const elapsed = Date.now() - startTime;
  const flashCount = flashTexts.length;

  log('query', 'info', `completed in ${elapsed}ms`, {
    detail: `${flashCount} flashes, ${unique.length} candidates`,
    elapsed,
    flashCount,
    candidateCount: unique.length,
    prompt: prompt.substring(0, 100),
    session_id: session_id || 'default'
  });

  // Build the flash block based on mode — include neuron names as handles for graph exploration.
  // With no flash and no raw line there is nothing to inject, not even a header.
  if (flashCount > 0 || rawShown.length > 0) {
    let flashBlock = `[UNDERTOW-FLASH] (${flashCount} flashes from ${unique.length} candidates, ${elapsed}ms)`;

    // Haiku's interpreted flashes (haiku or both mode)
    if (flashCount > 0) {
      flashBlock += `\nHaiku interpretation:\n${flashTexts.join('\n')}`;
    }

    // Raw neuron data for Opus (both mode only) — includes handles for graph exploration
    if (rawShown.length > 0) {
      flashBlock += `\nRaw neurons:\n${rawShown.map(r => `  [${r.type}] ${r.name}: ${r.flash} (${r.daemon})`).join('\n')}`;
      flashBlock += `\nNeuron handles: ${rawShown.map(r => `"${r.name}"${r.uid ? ` [${r.uid.substring(0, 8)}]` : ''}`).join(', ')}`;
    }

    log('query', 'info', 'flashes injected', {
      detail: flashTexts.join(' | ')
    });
    log('injection', 'info', 'CONTEXT INJECTED', { detail: flashBlock });

    const haikuResult = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: flashBlock } };
    setCachedQuery(prompt, cacheScope, haikuResult);
    return { responseJson: haikuResult, session };
  }

  log('query', 'info', 'no flashes to inject');
  setCachedQuery(prompt, cacheScope, {}); // Cache empty results too — don't re-run for nothing
  return { responseJson: {}, session };
}

export { QUERY_SYSTEM_PROMPT, QUERY_SYSTEM_PROMPT_CURATED, handleQuery, mapCwdToProject, isNeuronInProject, UNJUDGED_KEEP_MS };
