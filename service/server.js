import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });
import express from 'express';
import neo4j from 'neo4j-driver';
import { callLLM, resolveModel, getProvider, usesAnthropicProvider } from './llm.js';
import { mountMcp, createHttpDispatch } from './mcp.js';
import { apiTokenGuard } from './auth.js';
import { readFile, appendFile, mkdir, writeFile } from 'fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { basename as pathBasename } from 'path';
import { randomUUID } from 'crypto';
import { loadConfig, isDaemonEnabled, getDaemonConfig } from './daemons/loader.js';
import spider from './daemons/spider.js';
import prowler from './daemons/prowler.js';
import tapestry from './daemons/tapestry.js';
import wonder from './daemons/wonder.js';
import janitor from './daemons/janitor.js';
import { getEmbedding, isAvailable as embeddingsAvailable, getProviderInfo, initEmbeddings, getEmbeddingStatus, setEmbeddingReporter } from './embeddings.js';
import { handleQuery, QUERY_SYSTEM_PROMPT } from './daemons/impulse.js';
import { handleIngest, INGEST_SYSTEM_PROMPT, coerceNodeType } from './daemons/gobble.js';
import { summarizeForTurn, handleSessionStart, handleRehydrate, SUMMARIZE_SYSTEM_PROMPT, SESSION_START_SYSTEM_PROMPT } from './daemons/dreamer.js';
import keeper, { offPlaceGuard } from './daemons/keeper.js';
import { sanitizeNamespace, livePredicate, nsPredicate, setReservedNamespaces, reservedNamespaceGuard } from './namespaces.js';
import { embeddingCoverage } from './embedding-coverage.js';
import { FEEDBACK_VERDICTS, applyVerdictToNeuron } from './daemons/curated.js';
import { supersedeNeuron } from './supersede.js';
import { recordPursuitDay, pursuitWindow, windowStart, ensurePursuitDayConstraint } from './pursuit-day.js';
import { HELD_NAMESPACE, isHeld, releaseHeld, canRelease, listHeld, countHeld, heldCounters, countHeldNeurons } from './held.js';
import { operatorShadowCounters } from './operator-turn.js';
import { rewardChase } from './chase.js';
import { importVault, reverseTapestry } from './vault.js';
import vaultwatch from './daemons/vaultwatch.js';
import { resolve as pathResolve } from 'path';
import { homedir } from 'os';

// Embed a neuron's full text (name + flash + body) and store the vector.
// Full-text embedding outperforms summary-only by ~14 points Recall@8
// (eval 2026-09-01); the flashSummary arg remains as a fallback.
// Only the current version in the given namespace (the live graph by default)
// is read and written: a neuron of the same name elsewhere is left alone.
async function embedNeuron(name, flashSummary, ns = null) {
  if (!embeddingsAvailable()) return;
  try {
    const rows = await runCypher(
      `MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')} RETURN n.flash_summary AS flash, n.body AS body LIMIT 1`,
      { name, ns }
    );
    const flash = rows[0]?.flash || flashSummary || '';
    const body = rows[0]?.body || '';
    const text = `${name}. ${flash} ${body}`.slice(0, 1500);
    const embedding = await getEmbedding(text);
    if (embedding) {
      await runCypher(
        `MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')} SET n.embedding = $embedding`,
        { name, ns, embedding: Array.from(embedding) }
      );
    }
  } catch {}
}

// --- Config ---
const PORT = 3030;
// Bind loopback by default; set UNDERTOW_HOST=0.0.0.0 (or an interface IP) to accept remote callers.
const HOST = process.env.UNDERTOW_HOST || '127.0.0.1';
// Optional bearer token for /mcp and mutating /undertow/* routes (see auth.js).
const API_TOKEN = process.env.UNDERTOW_API_TOKEN || '';
// Mutating MCP tools (spider, ingest, correct action=delete) are off unless explicitly enabled.
const MCP_ALLOW_MUTATIONS = /^(1|true|yes|on)$/i.test(process.env.UNDERTOW_MCP_ALLOW_MUTATIONS || '');
// UNDERTOW_LOG_DIR overrides the log directory (the test run points it at a temp dir).
const LOG_DIR = process.env.UNDERTOW_LOG_DIR || join(__dirname, 'logs');
const LOG_FILE = join(LOG_DIR, `undertow-${new Date().toISOString().split('T')[0]}.log`);
const NEO4J_URI = process.env.NEO4J_URI || 'bolt://localhost:7687';
const NEO4J_USER = process.env.NEO4J_USER || 'neo4j';
const NEO4J_PASS = process.env.NEO4J_PASS;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// --- Env validation: fail fast on required keys, warn on optional ones ---
function requireEnv(name, value) {
  if (!value) {
    console.error(`[undertow] ${name} not set. Copy service/.env.example to service/.env and configure it.`);
    process.exit(1);
  }
}
function warnEnv(name, value, consequence) {
  if (!value) console.warn(`[undertow] ${name} not set — ${consequence}`);
}

requireEnv('NEO4J_PASS', NEO4J_PASS);
if (usesAnthropicProvider()) requireEnv('ANTHROPIC_API_KEY', ANTHROPIC_API_KEY);
// Only the gemini provider needs GEMINI_API_KEY; with a local provider the
// warning would falsely claim vector search is dead (and train operators to
// ignore the channel that reports real embedding problems).
if (getProviderInfo().provider === 'gemini') {
  warnEnv('GEMINI_API_KEY', process.env.GEMINI_API_KEY, 'vector search disabled');
}
warnEnv('BRAVE_API_KEY', process.env.BRAVE_API_KEY, 'Prowler upstream (Brave) disabled');
warnEnv('PERPLEXITY_API_KEY', process.env.PERPLEXITY_API_KEY, 'Prowler downstream (Perplexity) disabled');
// Model ids are resolved per role in llm.js (env-overridable, defaults unchanged).
const INGEST_MODEL = resolveModel('ingest');

// Resilient API call with retry + model fallback — delegates to the provider seam.
// Kept under this name because daemons receive it as `callAnthropic`.
function callAnthropic(model, system, userContent, maxTokens = 500, opts = {}) {
  return callLLM(model, system, userContent, maxTokens, { ...opts, log });
}

// --- Logging ---
async function log(endpoint, level, message, data = {}) {
  const ts = new Date().toISOString();
  const entry = { ts, endpoint, level, message, ...data };
  const line = JSON.stringify(entry) + '\n';

  // Console (colored)
  const prefix = level === 'error' ? '\x1b[31m' : level === 'warn' ? '\x1b[33m' : '\x1b[36m';
  console.log(`${prefix}[${endpoint}]\x1b[0m ${message}`, data.detail || '');

  // File (daily rotation)
  try {
    const logFile = join(LOG_DIR, `undertow-${new Date().toISOString().split('T')[0]}.log`);
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(logFile, line);
  } catch {}
}

// --- Clients ---
const driver = neo4j.driver(NEO4J_URI, neo4j.auth.basic(NEO4J_USER, NEO4J_PASS));
// Fail fast on a misconfigured LLM provider (bad UNDERTOW_LLM_PROVIDER / _MODULE).
try {
  await getProvider();
} catch (e) {
  console.error(`[undertow] LLM provider failed to load: ${e.message}`);
  process.exit(1);
}
const app = express();
if (API_TOKEN) app.use(apiTokenGuard(API_TOKEN));
app.use(express.json({ limit: '1mb' }));
// A client may not name a namespace the deployment reserves (config reservedNamespaces):
// such a request is refused here, before any route reads or writes it.
const reservedLoaded = loadConfig()
  .then(c => setReservedNamespaces(c.reservedNamespaces))
  .catch(e => console.error(`[undertow] reservedNamespaces not loaded: ${e.message}`));
app.use(reservedNamespaceGuard({ log: (...a) => log(...a), ready: reservedLoaded }));
// Tier 'off' excludes a place entirely: a tool or HTTP call that names an off cwd or an
// off session is refused here (the hook routes answer an off session themselves).
app.use(offPlaceGuard({ log: (...a) => log(...a) }));

// --- Undertow Toggle & Config ---
// Persist toggle state to survive restarts
const TOGGLE_FILE = join(__dirname, '.undertow-enabled');
let undertowEnabled = (() => {
  try { return readFileSync(TOGGLE_FILE, 'utf8').trim() !== 'false'; } catch { return true; }
})();
// Persisted like the toggle: a restart must not silently revert verbosity.
// Default 'haiku' matches the documented recommendation (clean context window).
const FLASHMODE_FILE = join(__dirname, '.undertow-flashmode');
let flashMode = (() => {
  try {
    const m = readFileSync(FLASHMODE_FILE, 'utf8').trim();
    return ['both', 'raw', 'haiku', 'curated'].includes(m) ? m : 'haiku';
  } catch { return 'haiku'; }
})(); // 'both' (Haiku + raw), 'raw' (neurons only, fast), 'haiku' (Haiku only, crafted), 'curated' (Haiku selects, stored neurons injected)

// --- Session State ---
const sessions = new Map(); // session_id -> { activeTopics: [], pendingFlashes: [] }

function getSession(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      activeTopics: [], pendingFlashes: [], lastActivity: Date.now(),
      currentProject: null, researchCount: 0, promptTimestamps: []
    });
  }
  const s = sessions.get(sessionId);
  s.lastActivity = Date.now();
  return s;
}

// Clean up old sessions every 30 minutes
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000; // 2 hours
  for (const [id, s] of sessions) {
    if (s.lastActivity < cutoff) sessions.delete(id);
  }
}, 30 * 60 * 1000);

// --- Neo4j Helpers ---
async function runCypher(query, params = {}) {
  const session = driver.session();
  try {
    const result = await session.run(query, params);
    return result.records.map(r => r.toObject());
  } finally {
    await session.close();
  }
}

// --- Endpoints ---

// Health check
app.get('/health', async (req, res) => {
  try {
    await runCypher('RETURN 1');
    // "ok" means everything this endpoint knows about works. Failing embeddings
    // make it "degraded", with the reason, instead of hiding behind "ok".
    const embeddings = getEmbeddingStatus();
    const degraded = embeddings.state === 'degraded' ? [`embeddings: ${embeddings.reason}`] : [];
    res.json({ status: degraded.length ? 'degraded' : 'ok', ...(degraded.length ? { degraded } : {}), neo4j: 'connected', enabled: undertowEnabled, uptime: process.uptime(), embeddings });
  } catch (e) {
    res.status(503).json({ status: 'error', neo4j: 'disconnected', error: e.message });
  }
});

// Toggle Undertow on/off
app.post('/undertow/toggle', (req, res) => {
  undertowEnabled = !undertowEnabled;
  try { writeFileSync(TOGGLE_FILE, String(undertowEnabled)); } catch {}
  log('toggle', 'info', `Undertow ${undertowEnabled ? 'ENABLED' : 'DISABLED'}`);
  res.json({ enabled: undertowEnabled });
});

app.get('/undertow/toggle', (req, res) => {
  res.json({ enabled: undertowEnabled, flashMode });
});

// Set flash mode: 'both', 'raw', 'haiku', 'curated'
app.post('/undertow/mode/:mode', (req, res) => {
  const valid = ['both', 'raw', 'haiku', 'curated'];
  if (!valid.includes(req.params.mode)) {
    return res.status(400).json({ error: `Invalid mode. Use: ${valid.join(', ')}` });
  }
  flashMode = req.params.mode;
  try { writeFileSync(FLASHMODE_FILE, flashMode); } catch {}
  log('config', 'info', `Flash mode set to: ${flashMode}`);
  res.json({ flashMode });
});

// POST /undertow/query — UserPromptSubmit hook
app.post('/undertow/query', async (req, res) => {
  if (!undertowEnabled) return res.json({});
  req.body.namespace = sanitizeNamespace(req.body.namespace);
  // Keeper gate: only conscious sessions get the involuntary flash pipeline,
  // and habituated (repeated loop-tick) prompts get nothing even then.
  // A call from the undertow_query MCP tool (mcp.js marks it) is a deliberate
  // request, not a person prompting: no turn-taking credit, no habituation, and
  // it is answered whatever the session's tier (keeper.gateQuery).
  const gate = keeper.gateQuery(req.body.session_id || 'default', req.body.cwd, req.body.undertow_tier, req.body.prompt, req.body.via);
  keeper.noteHook(req.body.session_id || 'default', req.body.hook_event_name);
  const sid = String(req.body.session_id || 'default').slice(0, 8);
  if (gate.habituated) {
    keeper.countFastPath(req.body.session_id || 'default');
    log('keeper', 'info', `habituated: repeated prompt from ${sid} — flash suppressed`);
    return res.json({});
  }
  if (gate.tier !== 'conscious') {
    keeper.countFastPath(req.body.session_id || 'default');
    log('keeper', 'info', `gated: ${gate.tier} session ${sid} — no flash pipeline`);
    return res.json({});
  }
  if (gate.promoted) log('keeper', 'info', 'session promoted to conscious — flashes begin this turn');
  try {
    const session = getSession(req.body.session_id || 'default');
    const { responseJson } = await handleQuery({
      req_body: req.body,
      session,
      runCypher,
      callAnthropic,
      getEmbedding,
      embeddingsAvailable,
      isDaemonEnabled,
      getDaemonConfig,
      wonder,
      prowler,
      log,
      flashMode
    });
    res.json(responseJson);
  } catch (e) {
    log('query', 'error', e.message);
    res.json({}); // Fail silently — don't block the conversation
  }
});

// POST /undertow/ingest — PostToolUse hook
app.post('/undertow/ingest', async (req, res) => {
  // Respond immediately, process async
  res.json({});
  if (!undertowEnabled) return;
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
});

// POST /undertow/summarize — Stop hook
app.post('/undertow/summarize', async (req, res) => {
  res.json({});
  if (!undertowEnabled) { log('toggle', 'info', 'Undertow DISABLED'); return; }
  keeper.noteHook(req.body.session_id || 'default', req.body.hook_event_name);
  if (!keeper.isConscious(req.body.session_id || 'default')) {
    keeper.countFastPath(req.body.session_id || 'default');
    log('keeper', 'info', `gated: ${keeper.tierOf(req.body.session_id || 'default')} session ${String(req.body.session_id || 'default').slice(0, 8)} — summarize skipped`);
    return;
  }
  log('hook', 'info', 'Stop');

  try {
    req.body.namespace = sanitizeNamespace(req.body.namespace);
    const session = getSession(req.body.session_id || 'default');
    await summarizeForTurn({
      req_body: req.body,
      session,
      runCypher,
      callAnthropic,
      embedNeuron,
      randomUUID,
      isDaemonEnabled,
      getDaemonConfig,
      wonder,
      spider,
      janitor,
      prowler,
      log
    }, keeper);
  } catch (e) {
    log('summarize', 'error', e.message);
  }
});

// POST /undertow/session-start — SessionStart hook
app.post('/undertow/session-start', async (req, res) => {
  if (!undertowEnabled) return res.json({});
  // Keeper: register the session; candidates get no context injection until
  // they earn attachment (or a cwd rule / explicit tier declares them).
  const entry = keeper.register(req.body.session_id || 'default', req.body.cwd, req.body.undertow_tier);
  keeper.noteHook(req.body.session_id || 'default', req.body.hook_event_name);
  if (entry.tier !== 'conscious') {
    keeper.countFastPath(req.body.session_id || 'default');
    log('keeper', 'info', `registered: ${entry.tier} session ${String(req.body.session_id || 'default').slice(0, 8)} — watching, no injection yet`);
    return res.json({});
  }
  log('hook', 'info', 'SessionStart');
  try {
    req.body.namespace = sanitizeNamespace(req.body.namespace);
    const session = getSession(req.body.session_id || 'default');
    const { responseJson } = await handleSessionStart({
      req_body: req.body,
      session,
      runCypher,
      callAnthropic,
      log
    });
    res.json(responseJson);
  } catch (e) {
    log('session-start', 'error', e.message);
    res.json({});
  }
});

// POST /undertow/rehydrate — PostCompact hook
app.post('/undertow/rehydrate', async (req, res) => {
  keeper.noteHook(req.body.session_id || 'default', req.body.hook_event_name);
  if (!keeper.isConscious(req.body.session_id || 'default')) { keeper.countFastPath(req.body.session_id || 'default'); return res.json({}); }
  log('hook', 'info', 'PostCompact');
  try {
    req.body.namespace = sanitizeNamespace(req.body.namespace);
    const session = getSession(req.body.session_id || 'default');
    const { responseJson } = await handleRehydrate({
      req_body: req.body,
      session,
      runCypher,
      log
    });
    res.json(responseJson);
  } catch (e) {
    log('rehydrate', 'error', e.message);
    res.json({});
  }
});

// Shared data fetcher used by both /undertow/stats and /undertow/stats.html
async function gatherStats() {
  const [counts, topPursued, topDismissed, decayDistribution, sourceBreakdown, daemonStatsRaw] = await Promise.all([
    runCypher('MATCH (n:Neuron) WHERE n.namespace IS NULL AND n.superseded IS NULL RETURN count(n) AS neurons').then(r => r[0]),
    runCypher(`
      MATCH (n:Neuron) WHERE n.times_surfaced > 0
      RETURN n.name, n.times_pursued, n.times_dismissed,
             CASE WHEN n.times_surfaced > 0
               THEN toFloat(n.times_pursued) / n.times_surfaced ELSE 0 END AS pursuitRate
      ORDER BY pursuitRate DESC LIMIT 10
    `),
    runCypher(`
      MATCH (n:Neuron) WHERE n.times_surfaced > 2
      RETURN n.name, n.times_pursued, n.times_dismissed,
             CASE WHEN n.times_surfaced > 0
               THEN toFloat(n.times_dismissed) / n.times_surfaced ELSE 0 END AS dismissRate
      ORDER BY dismissRate DESC LIMIT 10
    `),
    runCypher(`
      MATCH (n:Neuron) WHERE n.namespace IS NULL AND n.superseded IS NULL
      WITH CASE
        WHEN n.decay_score > 80 THEN 'high (>80)'
        WHEN n.decay_score > 40 THEN 'medium (40-80)'
        WHEN n.decay_score > 10 THEN 'low (10-40)'
        ELSE 'faded (<10)'
      END AS bracket, count(n) AS count
      RETURN bracket, count ORDER BY count DESC
    `),
    runCypher('MATCH (n:Neuron) WHERE n.namespace IS NULL AND n.superseded IS NULL RETURN n.source AS source, count(n) AS count ORDER BY count DESC'),
    // Per-daemon pursuit/dismissal totals (Item 2: calibration loop)
    runCypher(`
      MATCH (d:DaemonStat)
      RETURN d.name AS daemon,
             coalesce(d.pursued, 0) AS pursued,
             coalesce(d.dismissed, 0) AS dismissed
      ORDER BY pursued DESC
    `)
  ]);

  const synapseCount = await runCypher('MATCH (n:Neuron)-[s:SYNAPSE]->(m:Neuron) WHERE n.namespace IS NULL AND n.superseded IS NULL AND m.namespace IS NULL AND m.superseded IS NULL RETURN count(s) AS synapses').then(r => r[0]);
  const held = await countHeldNeurons({ runCypher }).catch(() => null);

  // Compute pursuit rate per daemon
  const daemonStats = (daemonStatsRaw || []).map(d => {
    const pursued = d.pursued?.low ?? d.pursued ?? 0;
    const dismissed = d.dismissed?.low ?? d.dismissed ?? 0;
    const total = pursued + dismissed;
    return {
      daemon: d.daemon,
      pursued,
      dismissed,
      total,
      pursuitRate: total > 0 ? pursued / total : 0
    };
  });

  return {
    neurons: counts.neurons?.low ?? counts.neurons,
    synapses: synapseCount.synapses?.low ?? synapseCount.synapses,
    held,
    topPursued,
    topDismissed,
    decayDistribution,
    sourceBreakdown,
    daemonStats,
    enabled: undertowEnabled
  };
}

// GET /undertow/stats — JSON calibration dashboard
app.get('/undertow/stats', async (req, res) => {
  try {
    res.json(await gatherStats());
  } catch (e) {
    log('stats', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /undertow/stats.html — human-readable view of the same data
app.get('/undertow/stats.html', async (req, res) => {
  try {
    const s = await gatherStats();
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
    const num = (v) => v?.low ?? v ?? 0;
    const pct = (n) => (n * 100).toFixed(1) + '%';

    const rows = (arr, fn) => (arr || []).map(fn).join('');
    const html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8" />
<title>Undertow — stats</title>
<style>
  :root { --bone:#f4ecdb; --ink:#0b0b0d; --shade:#e8dec7; --murk:#1a3a3f; --lumen:#3a8a92; }
  * { box-sizing: border-box; }
  body {
    font-family: 'JetBrains Mono', 'Courier New', monospace;
    background: var(--bone); color: var(--ink);
    padding: 48px 32px; max-width: 980px; margin: 0 auto;
    font-size: 13px; line-height: 1.55;
  }
  h1 { font-family: Georgia, 'Times New Roman', serif; font-weight: 300; font-size: 42px;
       letter-spacing: -0.02em; margin: 0 0 4px; }
  h1 em { font-style: italic; font-weight: 700; }
  .lede { opacity: 0.6; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase;
          border-bottom: 1px solid var(--ink); padding-bottom: 16px; margin-bottom: 28px; }
  h2 { font-family: Georgia, serif; font-weight: 400; font-style: italic; font-size: 20px;
       margin: 36px 0 12px; letter-spacing: -0.01em; }
  table { border-collapse: collapse; width: 100%; margin-bottom: 16px; }
  th, td { padding: 7px 12px; text-align: left; font-size: 12px; border-bottom: 1px solid rgba(11,11,13,0.12); }
  th { background: var(--shade); font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; font-size: 10px; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .meta { display: flex; gap: 24px; flex-wrap: wrap; margin-bottom: 8px; }
  .meta div { padding: 8px 14px; background: var(--shade); }
  .meta strong { color: var(--murk); }
  .empty { opacity: 0.5; font-style: italic; padding: 12px 0; }
  .bar { display: inline-block; height: 6px; background: var(--murk); vertical-align: middle; margin-left: 4px; }
</style>
</head><body>

<h1>Under<em>tow</em> · stats</h1>
<p class="lede">calibration dashboard · ${s.enabled ? 'enabled' : 'disabled'}</p>

<div class="meta">
  <div><strong>${num(s.neurons)}</strong> neurons</div>
  <div><strong>${num(s.synapses)}</strong> synapses</div>
  <div>service: <strong>${s.enabled ? 'on' : 'off'}</strong></div>
</div>

<h2>Per-daemon pursuit rates</h2>
${s.daemonStats.length === 0 ? '<p class="empty">No daemon stats yet — calibration data accrues as flashes are pursued or dismissed.</p>' : `
<table>
  <thead><tr><th>daemon</th><th class="num">pursued</th><th class="num">dismissed</th><th class="num">total</th><th class="num">rate</th><th>distribution</th></tr></thead>
  <tbody>
    ${rows(s.daemonStats, d => `<tr>
      <td>${esc(d.daemon)}</td>
      <td class="num">${d.pursued}</td>
      <td class="num">${d.dismissed}</td>
      <td class="num">${d.total}</td>
      <td class="num">${pct(d.pursuitRate)}</td>
      <td><span class="bar" style="width:${(d.pursuitRate * 200).toFixed(0)}px;"></span></td>
    </tr>`)}
  </tbody>
</table>`}

<h2>Top pursued neurons</h2>
${(s.topPursued || []).length === 0 ? '<p class="empty">No pursued neurons yet.</p>' : `
<table>
  <thead><tr><th>name</th><th class="num">pursued</th><th class="num">dismissed</th><th class="num">rate</th></tr></thead>
  <tbody>
    ${rows(s.topPursued, r => `<tr>
      <td>${esc(r['n.name'])}</td>
      <td class="num">${num(r['n.times_pursued'])}</td>
      <td class="num">${num(r['n.times_dismissed'])}</td>
      <td class="num">${pct(r.pursuitRate)}</td>
    </tr>`)}
  </tbody>
</table>`}

<h2>Top dismissed neurons</h2>
${(s.topDismissed || []).length === 0 ? '<p class="empty">No dismissed neurons yet.</p>' : `
<table>
  <thead><tr><th>name</th><th class="num">pursued</th><th class="num">dismissed</th><th class="num">rate</th></tr></thead>
  <tbody>
    ${rows(s.topDismissed, r => `<tr>
      <td>${esc(r['n.name'])}</td>
      <td class="num">${num(r['n.times_pursued'])}</td>
      <td class="num">${num(r['n.times_dismissed'])}</td>
      <td class="num">${pct(r.dismissRate)}</td>
    </tr>`)}
  </tbody>
</table>`}

<h2>Decay distribution</h2>
<table>
  <thead><tr><th>bracket</th><th class="num">count</th></tr></thead>
  <tbody>${rows(s.decayDistribution, r => `<tr><td>${esc(r.bracket)}</td><td class="num">${num(r.count)}</td></tr>`)}</tbody>
</table>

<h2>Source breakdown</h2>
<table>
  <thead><tr><th>source</th><th class="num">count</th></tr></thead>
  <tbody>${rows(s.sourceBreakdown, r => `<tr><td>${esc(r.source || '(unknown)')}</td><td class="num">${num(r.count)}</td></tr>`)}</tbody>
</table>

</body></html>`;
    res.set('Content-Type', 'text/html; charset=utf-8').send(html);
  } catch (e) {
    log('stats', 'error', e.message);
    res.status(500).send(`<pre>error: ${e.message}</pre>`);
  }
});

// GET /undertow/patterns — Cross-session pattern detection (M5)
app.get('/undertow/patterns', async (req, res) => {
  try {
    const [recurringTopics, bridgeNodes, trainOfThought] = await Promise.all([
      // Topics that appear in 3+ temporal chains
      runCypher(`
        MATCH (n:Neuron)-[s:SYNAPSE {edge_type: 'temporal'}]-()
        WITH n, count(s) AS appearances
        WHERE appearances >= 3
        RETURN n.name, n.flash_summary, appearances
        ORDER BY appearances DESC LIMIT 10
      `),
      // Bridge nodes connecting otherwise disconnected clusters
      runCypher(`
        MATCH (a:Neuron)-[:SYNAPSE]-(bridge:Neuron)-[:SYNAPSE]-(b:Neuron)
        WHERE NOT (a)-[:SYNAPSE]-(b)
        AND a.node_type <> b.node_type
        AND a <> b AND a <> bridge AND b <> bridge
        WITH bridge, collect(DISTINCT a.name) AS cluster_a, collect(DISTINCT b.name) AS cluster_b
        RETURN bridge.name, bridge.flash_summary,
               size(cluster_a) + size(cluster_b) AS connections,
               cluster_a[..3] AS sample_a, cluster_b[..3] AS sample_b
        ORDER BY connections DESC LIMIT 10
      `),
      // Recent trains of thought
      runCypher(`
        MATCH path = (a:Neuron)-[:SYNAPSE {edge_type: 'temporal'}]->(b:Neuron)
        WHERE a.created_at > datetime() - duration('P7D')
        RETURN a.name AS from_topic, b.name AS to_topic, a.created_at AS when
        ORDER BY a.created_at DESC LIMIT 20
      `)
    ]);

    res.json({ recurringTopics, bridgeNodes, trainOfThought });
  } catch (e) {
    log('patterns', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/external-ingest — Cross-agent memory intake (M5)
app.post('/undertow/external-ingest', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  try {
    const { text, source, agent_name } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });

    const agentSource = source || agent_name || 'external';

    // Use Haiku to evaluate and create neurons
    const extResult = await callAnthropic(INGEST_MODEL, INGEST_SYSTEM_PROMPT, `Tool: ExternalIngest
Input: ${JSON.stringify({ source: agentSource, text: text.substring(0, 1000) })}
Response: [external agent memory submission]`);
    if (!extResult) return res.json({ status: 'api_error' });

    const responseText = extResult.response.content[0]?.text || '{}';
    let parsed;
    try {
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { action: 'skip' };
    } catch {
      return res.json({ status: 'parse_error' });
    }

    if (parsed.action === 'skip' || !parsed.neuron) {
      return res.json({ status: 'skipped' });
    }

    const n = parsed.neuron;
    await runCypher(`
      CREATE (n:Neuron {
        uid: $uid, name: $name, node_type: $type, tier: $tier,
        flash_summary: $flash, body: $body,
        source: $source, decay_score: 50, base_score: 50,
        times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
        created_at: datetime(), last_surfaced: datetime()
      })
    `, {
      uid: randomUUID(), name: n.name, type: coerceNodeType(n.node_type), tier: n.tier || 'T2_working',
      flash: n.flash_summary, body: n.body || '', source: agentSource
    });

    if (parsed.connections?.length) {
      for (const conn of parsed.connections) {
        await runCypher(`
          MATCH (src:Neuron {name: $src})
          MATCH (tgt:Neuron {name: $tgt})
          CREATE (src)-[:SYNAPSE {
            weight: $weight, edge_type: $edgeType,
            context: $context, created_at: datetime()
          }]->(tgt)
        `, {
          src: n.name, tgt: conn.target_name,
          weight: conn.weight || 0.5, edgeType: conn.edge_type || 'associative',
          context: conn.context || ''
        }).catch(e => log('error', 'warn', e.message));
      }
    }

    log('external-ingest', 'info', `${agentSource}: ${n.name}`);
    res.json({ status: 'created', neuron: n.name });
  } catch (e) {
    log('external-ingest', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/correct — Agent-initiated memory correction
// The ego corrects the Id. Investigate the neuron, verify the change is sound, then apply.
app.post('/undertow/correct', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  try {
    const { neuron, action, flash_summary, body, reason, tier } = req.body;
    // The live graph unless the caller names a namespace (a held neuron: "quarantine").
    const ns = sanitizeNamespace(req.body.namespace);
    if (!neuron) return res.status(400).json({ error: 'neuron name required' });
    if (!action) return res.status(400).json({ error: 'action required (update, delete, demote)' });
    if (!reason) return res.status(400).json({ error: 'reason required — explain why this correction is needed' });

    // Step 1: Investigate — fetch the neuron and its connections
    const existing = await runCypher(`
      MATCH (n:Neuron {name: $name})
      WHERE ${nsPredicate('n')}
      OPTIONAL MATCH (n)-[s:SYNAPSE]-(connected:Neuron)
      RETURN n.name AS name, n.flash_summary AS flash, n.node_type AS type,
             n.tier AS tier, n.base_score AS score, n.source AS source,
             n.times_surfaced AS surfaced, n.times_pursued AS pursued,
             n.created_at AS created,
             collect(DISTINCT connected.name) AS connections
      LIMIT 1
    `, { name: neuron, ns });

    if (existing.length === 0) {
      return res.json({ status: 'not_found', neuron });
    }

    const node = existing[0];
    log('correct', 'info', `investigating: ${neuron}`, {
      detail: `action: ${action}, reason: ${reason}, connections: ${node.connections?.length || 0}`
    });

    if (action === 'delete') {
      // Only delete if it has few connections (structural safety)
      const connCount = node.connections?.length || 0;
      if (connCount > 5) {
        log('correct', 'warn', `refused delete: ${neuron} has ${connCount} connections — demote instead`);
        return res.json({
          status: 'refused',
          reason: `neuron has ${connCount} connections — too structurally important to delete. Use action: "demote" instead.`,
          connections: node.connections
        });
      }
      await runCypher(`MATCH (n:Neuron {name: $name}) WHERE ${nsPredicate('n')} DETACH DELETE n`, { name: neuron, ns });
      log('correct', 'info', `DELETED: ${neuron}`, { detail: reason });
      return res.json({ status: 'deleted', neuron, reason });
    }

    if (action === 'demote') {
      await runCypher(`
        MATCH (n:Neuron {name: $name})
        WHERE ${nsPredicate('n')}
        SET n.tier = 'T3_archive', n.base_score = 10, n.last_surfaced = datetime()
      `, { name: neuron, ns });
      log('correct', 'info', `DEMOTED: ${neuron} → T3_archive, base_score=10`, { detail: reason });
      return res.json({ status: 'demoted', neuron, reason });
    }

    if (action === 'update') {
      // Supersession, not overwrite: the old version is archived and linked
      // via SUPERSEDES so "what was it before" stays answerable.
      const superseded = await supersedeNeuron({
        runCypher, randomUUID, log,
        name: neuron, ns,
        flash: flash_summary, body: body !== undefined ? body : undefined,
        reason
      });
      if (!superseded) return res.json({ status: 'not_found', neuron });
      if (tier) {
        await runCypher(`MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')} SET n.tier = $tier`, { name: neuron, tier, ns });
      }
      // Re-embed the new version — otherwise vector search keeps matching the
      // stale text and the corrected neuron resurfaces on the old terms.
      let reEmbedded = false;
      // (A held neuron carries no embedding until it is released.)
      if (flash_summary && ns !== HELD_NAMESPACE) {
        await embedNeuron(neuron, flash_summary, ns);
        reEmbedded = embeddingsAvailable();
      }
      log('correct', 'info', `SUPERSEDED: ${neuron}`, { detail: `reason: ${reason}, changes: ${flash_summary ? 'flash' : ''} ${body !== undefined ? 'body' : ''} ${tier ? 'tier' : ''}${reEmbedded ? ' (re-embedded)' : ''}`.trim() });
      return res.json({ status: 'superseded', neuron, reason, previous: node.flash, reEmbedded });
    }

    res.status(400).json({ error: `unknown action: ${action}. Use update, delete, or demote.` });
  } catch (e) {
    log('correct', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/janitor — Run janitor daemon (content-quality cleanup)
app.post('/undertow/janitor', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  if (!isDaemonEnabled('janitor')) return res.json({ status: 'daemon disabled' });

  try {
    const result = await janitor.run({ runCypher, log, namespace: sanitizeNamespace(req.body && req.body.namespace) });
    res.json({ status: 'ok', ...result });
  } catch (e) {
    log('janitor', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/chase — Agent followed up on a flash by exploring the graph
// This is the strongest pursuit signal — reward the neuron and its connections
app.post('/undertow/chase', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  try {
    const { session_id } = req.body;
    const heldUid = typeof req.body.uid === 'string' && /^[0-9a-f-]{8,36}$/i.test(req.body.uid.trim()) ? req.body.uid.trim().toLowerCase() : null;
    let neuron = req.body.neuron;
    if (!neuron && !heldUid) return res.status(400).json({ error: 'neuron name required' });
    // A client in its own namespace chases its own neurons; the live graph by default.
    const ns = sanitizeNamespace(req.body.namespace) ?? (session_id && sessions.get(session_id)?.namespace) ?? null;

    // A chase by a human session is use: a held neuron (written from an agent
    // session) joins the live graph. By name when no live neuron has that name
    // (a chase by name means the live one); by uid, from GET /undertow/held, always.
    // An agent session, an unknown session or no session id releases nothing.
    // (Held neurons belong to the live graph: none of this applies in a client namespace.)
    let released = null;
    const liveExists = neuron && ns === null
      ? (await runCypher(`MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')} RETURN n.name AS name LIMIT 1`, { name: neuron, ns: null })).length > 0
      : false;
    if (ns === null && (heldUid || (!liveExists && await isHeld({ runCypher, name: neuron })))) {
      const may = await canRelease(keeper, session_id, { cwd: req.body.cwd });
      if (!may.ok) {
        countHeld('releaseRefused');
        log('keeper', 'info', 'chase of a held neuron: not released', { detail: may.reason });
        return res.json({ status: 'held', neuron: neuron || null, released: false, reason: may.reason, note: 'this neuron is held (written from an agent session); it was not released or rewarded. See GET /undertow/held' });
      }
      released = await releaseHeld({ runCypher, name: heldUid ? null : neuron, uid: heldUid, by: 'chase', log, randomUUID });
      if (!released.released) return res.status(404).json({ status: 'not_found', error: 'no held neuron matched', neuron: neuron || null });
      neuron = released.name;
      embedNeuron(released.name, released.flash_summary).catch(e => log('error', 'warn', e.message));
    }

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
});

// GET /undertow/neuron — read-only neighborhood lookup (no score changes).
// ?name=<exact name> or ?uid=<uid or 8+ char prefix>, &limit=12 (max 30), &namespace=<ns>
// Only live (non-superseded) neurons in the requested namespace are returned.
app.get('/undertow/neuron', async (req, res) => {
  try {
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const uid = typeof req.query.uid === 'string' ? req.query.uid.trim().toLowerCase() : '';
    if (!name && !uid) return res.status(400).json({ error: 'name or uid required' });
    if (uid && !/^[0-9a-f-]{4,36}$/.test(uid)) return res.status(400).json({ error: 'uid must be a uid or a hex prefix of it (4+ chars)' });
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 12, 1), 30);
    const ns = sanitizeNamespace(req.query.namespace);

    const matches = await runCypher(`
      MATCH (n:Neuron)
      WHERE ${livePredicate('n')} AND ${uid ? 'toLower(n.uid) STARTS WITH $uid' : 'n.name = $name'}
      RETURN n.uid AS uid, n.name AS name, n.node_type AS type, n.flash_summary AS flash_summary,
             n.body AS body, n.tier AS tier, toString(n.event_date) AS event_date,
             n.project AS project, n.namespace AS namespace,
             n.times_surfaced AS times_surfaced, n.times_pursued AS times_pursued,
             n.times_dismissed AS times_dismissed, n.base_score AS base_score,
             n.needs_review AS needs_review
      LIMIT 6
    `, { name, uid, ns });

    if (matches.length === 0) {
      return res.status(404).json({ error: `no live neuron found for ${uid ? `uid prefix "${uid}"` : `name "${name}"`}${ns ? ` in namespace "${ns}"` : ''}` });
    }
    if (matches.length > 1) {
      return res.status(409).json({
        error: 'ambiguous: more than one neuron matches; retry with a longer uid or the exact name',
        candidates: matches.map(m => ({ name: m.name, uid: m.uid, type: m.type }))
      });
    }
    // Neo4j integers arrive as {low, high}; flatten them for JSON consumers.
    const plain = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, neo4j.isInt(v) ? v.toNumber() : v]));
    const neuron = plain(matches[0]);
    if (ns === HELD_NAMESPACE) {
      const asker = typeof req.query.session_id === 'string' && req.query.session_id ? req.query.session_id.slice(0, 8) : 'not given';
      log('held', 'info', `held neuron read: ${String(neuron.uid || 'no uid').slice(0, 8)}`, { detail: `session ${asker}` });
    }
    const connected = (await runCypher(`
      MATCH (n:Neuron {uid: $uid})-[s:SYNAPSE]-(c:Neuron)
      WHERE ${livePredicate('c')}
      RETURN c.name AS name, c.uid AS uid, c.node_type AS type, c.flash_summary AS flash_summary,
             s.weight AS weight, s.edge_type AS edge_type,
             CASE WHEN startNode(s) = n THEN 'out' ELSE 'in' END AS direction
      ORDER BY s.weight DESC
      LIMIT toInteger($limit)
    `, { uid: neuron.uid, limit, ns })).map(plain);
    res.json({ neuron, connected, connected_returned: connected.length, limit });
  } catch (e) {
    log('neuron', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/feedback — explicit ground-truth verdict on a surfaced neuron.
// { neuron, verdict: used|useful|irrelevant|wrong, note?, session_id? }
// Recorded on the session; Dreamer applies it at the next Stop in place of its own
// pursuit inference for that neuron. With no matching session it is applied directly.
app.post('/undertow/feedback', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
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

    let ns = sanitizeNamespace(req.body.namespace) ?? (session_id && sessions.get(session_id)?.namespace) ?? null;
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
});

// POST /undertow/spider — Run spider daemon (batch edge discovery + pruning + GDS)
// Body { mode: "full" } runs the full-graph Haiku edge-discovery sweep instead.
app.post('/undertow/spider', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  if (!isDaemonEnabled('spider')) return res.json({ status: 'daemon disabled' });

  const fullSweep = req.body && req.body.mode === 'full';
  const spiderNs = sanitizeNamespace(req.body && req.body.namespace);

  // Respond with accepted, process async
  res.json({ status: 'started', mode: fullSweep ? 'full' : 'incremental', namespace: spiderNs || 'live' });

  try {
    const args = { runCypher, callAnthropic, config: getDaemonConfig('spider'), log, namespace: spiderNs };
    const result = fullSweep ? await spider.runFullSweep(args) : await spider.run(args);
    log('spider', 'info', `spider ${fullSweep ? 'full sweep' : 'run'} complete`, { detail: JSON.stringify(result) });
  } catch (e) {
    log('spider', 'error', `spider failed: ${e.message}`);
  }
});

// POST /undertow/ingest-vault — import a folder of markdown / an Obsidian vault.
// Body: { dir, namespace?, project?, spider?: true|"full" }
// One neuron per note; frontmatter carries title/type/tier/event_date/summary;
// [[wikilinks]] between imported notes become SYNAPSE edges. Idempotent via a
// content-hash ledger; changed notes SUPERSEDE their neuron.
app.post('/undertow/ingest-vault', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  try {
    const { dir, project } = req.body || {};
    if (!dir) return res.status(400).json({ error: 'dir required' });
    const namespace = sanitizeNamespace(req.body.namespace);
    const result = await importVault({ dir, namespace, project, runCypher, embedNeuron, log });
    if (req.body.spider) {
      const mode = req.body.spider === 'full' ? 'full' : 'incremental';
      const args = { runCypher, callAnthropic, config: getDaemonConfig('spider'), log, namespace };
      (mode === 'full' ? spider.runFullSweep(args) : spider.run(args))
        .then((r) => log('spider', 'info', `post-import spider (${mode}) complete`, { detail: JSON.stringify(r) }))
        .catch((e) => log('spider', 'error', `post-import spider failed: ${e.message}`));
      result.spider = `${mode} started`;
    }
    res.json({ status: 'ok', ...result });
  } catch (e) {
    log('vault', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/tapestry-import — reverse-tapestry: pull human edits made in
// the exported Obsidian vault back into the graph as supersessions.
app.post('/undertow/tapestry-import', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  try {
    const configured = (req.body?.vaultPath || getDaemonConfig('tapestry').vaultPath || './obsidian-vault').replace('~', homedir());
    const vaultPath = pathResolve(__dirname, '..', configured);
    const result = await reverseTapestry({ vaultPath, runCypher, embedNeuron, log });
    res.json({ status: 'ok', ...result });
  } catch (e) {
    log('vault', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/ingest-url — Web content ingestion (M8)
app.post('/undertow/ingest-url', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  try {
    const { url, context } = req.body;
    if (!url) return res.status(400).json({ error: 'url required' });

    log('ingest-url', 'info', `ingesting: ${url}`);

    // Fetch URL content
    let content;
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'Undertow/1.0 (knowledge-graph-ingestor)' },
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) return res.json({ status: 'fetch_failed', code: response.status });
      const html = await response.text();
      // Simple HTML to text: strip tags, decode entities, collapse whitespace
      content = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim()
        .substring(0, 4000);
    } catch (e) {
      return res.json({ status: 'fetch_error', error: e.message });
    }

    if (!content || content.length < 50) {
      return res.json({ status: 'empty_content' });
    }

    // Haiku evaluates what's worth remembering
    const evalResult = await callAnthropic(INGEST_MODEL,
      `You are Undertow's web ingestor. Extract key insights worth remembering from this web page.

CRITICAL: Return ONLY valid JSON. No markdown fences. No code blocks. No backticks.
CRITICAL: In flash_summary and body fields, use ONLY plain text. Never include code, JSON, curly braces, or special characters. Describe concepts in plain English.
CRITICAL: Keep body fields SHORT (under 100 chars) or omit them.

Return this exact structure:
{"neurons": [{"name": "short name", "node_type": "topic", "tier": "T2_working", "flash_summary": "plain text sentence under 100 chars"}], "connections": []}

Maximum 5 neurons. If nothing worth remembering, return {"neurons": [], "connections": []}.`,
      `URL: ${url}\n${context ? `Context: ${context}\n` : ''}Content:\n${content}`, 1500);

    if (!evalResult) return res.json({ status: 'api_error' });

    let responseText = evalResult.response.content[0]?.text || '{}';
    responseText = responseText.replace(/```json\s*/gi, '').replace(/```\s*/gi, '');
    let parsed;
    try {
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      let jsonStr = jsonMatch ? jsonMatch[0] : '{"neurons":[]}';
      const openBrackets = (jsonStr.match(/\[/g) || []).length;
      const closeBrackets = (jsonStr.match(/\]/g) || []).length;
      const openBraces = (jsonStr.match(/\{/g) || []).length;
      const closeBraces = (jsonStr.match(/\}/g) || []).length;
      for (let i = 0; i < openBrackets - closeBrackets; i++) jsonStr += ']';
      for (let i = 0; i < openBraces - closeBraces; i++) jsonStr += '}';
      jsonStr = jsonStr.replace(/,\s*\]/g, ']').replace(/,\s*\}/g, '}');
      parsed = JSON.parse(jsonStr);
    } catch { parsed = { neurons: [] }; }

    const created = [];
    for (const n of (parsed.neurons || [])) {
      const existing = await runCypher('MATCH (n:Neuron {name: $name}) RETURN n.name LIMIT 1', { name: n.name });
      if (existing.length === 0) {
        await runCypher(`
          CREATE (n:Neuron {
            name: $name, node_type: $type, tier: $tier,
            flash_summary: $flash, body: $body,
            source: 'web', base_score: 50, decay_score: 50,
            times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
            created_at: datetime(), last_surfaced: datetime(),
            source_url: $url, project: 'general'
          })
        `, {
          uid: randomUUID(), name: n.name, type: coerceNodeType(n.node_type), tier: n.tier || 'T2_working',
          flash: n.flash_summary, body: n.body || '', url
        });
        created.push(n.name);
        embedNeuron(n.name, n.flash_summary).catch(e => log('error', 'warn', e.message));
      }
    }

    // Create connections
    for (const conn of (parsed.connections || [])) {
      await runCypher(`
        MATCH (src:Neuron {name: $src})
        MATCH (tgt:Neuron {name: $tgt})
        WHERE NOT (src)-[:SYNAPSE]-(tgt)
        CREATE (src)-[:SYNAPSE {
          weight: $weight, edge_type: $edgeType,
          context: $context, created_at: datetime(), source: 'web'
        }]->(tgt)
      `, {
        src: conn.source, tgt: conn.target,
        weight: conn.weight || 0.5, edgeType: conn.edge_type || 'associative',
        context: conn.context || ''
      }).catch(e => log('error', 'warn', e.message));
    }

    log('ingest-url', 'info', `created ${created.length} neurons from ${url}`, { detail: created.join(', ') });
    res.json({ status: 'ok', neurons: created });
  } catch (e) {
    log('ingest-url', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/ingest-file — Local file ingestion (M8)
app.post('/undertow/ingest-file', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  try {
    const { path: filePath, context } = req.body;
    if (!filePath) return res.status(400).json({ error: 'path required' });

    log('ingest-file', 'info', `ingesting: ${filePath}`);

    let content;
    try {
      content = await readFile(filePath, 'utf8');
      content = content.substring(0, 4000); // Chunk limit
    } catch (e) {
      return res.json({ status: 'read_error', error: e.message });
    }

    if (!content || content.length < 20) {
      return res.json({ status: 'empty_content' });
    }

    const evalResult = await callAnthropic(INGEST_MODEL,
      `You are Undertow's file ingestor. Extract key insights, facts, or concepts worth remembering from this file content.

CRITICAL: Return ONLY valid JSON. No markdown fences. No code blocks. No backticks.
CRITICAL: In flash_summary and body fields, use ONLY plain text. Never include code snippets, JSON, curly braces, square brackets, or special characters that could break JSON parsing. Describe code concepts in plain English instead of quoting code.
CRITICAL: Keep body fields SHORT (under 100 chars) or omit them. Do not paste source content into body.

Return this exact structure:
{"neurons": [{"name": "short name", "node_type": "topic", "tier": "T2_working", "flash_summary": "plain text sentence under 100 chars"}], "connections": []}

Maximum 5 neurons. Quality over quantity. If nothing is worth remembering, return {"neurons": [], "connections": []}.`,
      `File: ${filePath}\n${context ? `Context: ${context}\n` : ''}Content (summarize, do not quote verbatim):\n${content.replace(/[{}[\]]/g, ' ')}`, 1500);

    if (!evalResult) return res.json({ status: 'api_error' });

    let responseText = evalResult.response.content[0]?.text || '{}';
    // Strip markdown code fences if present
    responseText = responseText.replace(/```json\s*/gi, '').replace(/```\s*/gi, '');
    let parsed;
    try {
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      let jsonStr = jsonMatch ? jsonMatch[0] : '{"neurons":[]}';
      // Fix truncated JSON: if array is cut off, close it
      const openBrackets = (jsonStr.match(/\[/g) || []).length;
      const closeBrackets = (jsonStr.match(/\]/g) || []).length;
      const openBraces = (jsonStr.match(/\{/g) || []).length;
      const closeBraces = (jsonStr.match(/\}/g) || []).length;
      for (let i = 0; i < openBrackets - closeBrackets; i++) jsonStr += ']';
      for (let i = 0; i < openBraces - closeBraces; i++) jsonStr += '}';
      // Remove trailing comma before closing bracket/brace
      jsonStr = jsonStr.replace(/,\s*\]/g, ']').replace(/,\s*\}/g, '}');
      parsed = JSON.parse(jsonStr);
    } catch (pe) {
      log('ingest-file', 'warn', `parse error: ${pe.message}`);
      log('ingest-file', 'info', `raw_response: ${responseText.substring(0, 300)}`);
      parsed = { neurons: [] };
    }
    log('ingest-file', 'info', `parsed_neurons_count: ${(parsed.neurons || []).length}`);

    const created = [];
    for (const n of (parsed.neurons || [])) {
      const existing = await runCypher('MATCH (n:Neuron {name: $name}) RETURN n.name LIMIT 1', { name: n.name });
      if (existing.length === 0) {
        await runCypher(`
          CREATE (n:Neuron {
            name: $name, node_type: $type, tier: $tier,
            flash_summary: $flash, body: $body,
            source: 'file', base_score: 50, decay_score: 50,
            times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
            created_at: datetime(), last_surfaced: datetime(),
            source_path: $path, project: $project
          })
        `, {
          uid: randomUUID(), name: n.name, type: coerceNodeType(n.node_type), tier: n.tier || 'T2_working',
          flash: n.flash_summary, body: n.body || '', path: filePath,
          project: req.body.project || 'general'
        });
        created.push(n.name);
        embedNeuron(n.name, n.flash_summary).catch(e => log('error', 'warn', e.message));
      } else {
        log('ingest-file', 'info', `duplicate_skipped: ${n.name}`);
      }
    }

    for (const conn of (parsed.connections || [])) {
      await runCypher(`
        MATCH (src:Neuron {name: $src})
        MATCH (tgt:Neuron {name: $tgt})
        WHERE NOT (src)-[:SYNAPSE]-(tgt)
        CREATE (src)-[:SYNAPSE {
          weight: $weight, edge_type: $edgeType,
          context: $context, created_at: datetime(), source: 'file'
        }]->(tgt)
      `, {
        src: conn.source, tgt: conn.target,
        weight: conn.weight || 0.5, edgeType: conn.edge_type || 'associative',
        context: conn.context || ''
      }).catch(e => log('error', 'warn', e.message));
    }

    log('ingest-file', 'info', `created ${created.length} neurons from ${filePath}`, { detail: created.join(', ') });
    res.json({ status: 'ok', neurons: created });
  } catch (e) {
    log('ingest-file', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/wiki-sync — Generate/update Obsidian vault from graph
app.post('/undertow/wiki-sync', async (req, res) => {
  if (!undertowEnabled) return res.json({ status: 'disabled' });
  if (!isDaemonEnabled('tapestry')) return res.json({ status: 'daemon disabled — enable via POST /undertow/daemon-config/tapestry {"enabled": true}' });

  try {
    const result = await tapestry.project({ runCypher, config: getDaemonConfig('tapestry'), log });
    res.json({ status: 'ok', ...result });
  } catch (e) {
    log('tapestry', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /undertow/keeper — Keeper ledger snapshot (sessions by tier, fast-path stats)
app.get('/undertow/keeper', (req, res) => {
  res.json({ ...keeper.snapshot(), held: heldCounters(), operatorTurnShadow: operatorShadowCounters() });
});

// GET /undertow/held — what is held (insights written from agent sessions, and
// observer ingest), newest first. ?limit=50 (max 200). Read-only and open to any
// caller; only release is restricted (a chase or used/useful verdict from a human session).
app.get('/undertow/held', async (req, res) => {
  try {
    const held = await listHeld({ runCypher, limit: req.query.limit });
    // Every read of the held tier is logged: how much, and who asked when they say. No names.
    const asker = typeof req.query.session_id === 'string' && req.query.session_id ? req.query.session_id.slice(0, 8) : 'not given';
    log('held', 'info', `held list read: ${held.length} returned`, { detail: `limit ${req.query.limit ?? 'default'}, session ${asker}` });
    res.json({
      held, returned: held.length, total: await countHeldNeurons({ runCypher }),
      release: 'POST /undertow/chase {neuron or uid, session_id} or POST /undertow/feedback {neuron, verdict: used|useful, session_id}, where session_id is a human session; read one with GET /undertow/neuron?name=...&namespace=quarantine'
    });
  } catch (e) {
    log('held', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /undertow/keeper — Manual override: {"session_id": "...", "tier": "conscious|observer|drone|off|candidate"}
// and/or {"session_id": "...", "kind": "agent|human"} to declare who the session is
// (an agent session's insights are held; "kind": null clears the declaration).
// Declaring a session human asks the launcher rosters first: refused when a roster
// lists the session or does not answer.
app.post('/undertow/keeper', async (req, res) => {
  const { session_id, tier, kind } = req.body || {};
  if (!session_id || (!tier && kind === undefined)) return res.status(400).json({ error: 'session_id and tier or kind required' });
  if (tier) {
    const ok = keeper.setTier(session_id, tier);
    if (!ok) return res.status(400).json({ error: 'invalid tier' });
    log('keeper', 'info', `manual override: ${String(session_id).slice(0, 8)} → ${tier}`);
  }
  if (kind === 'human') {
    const declared = await keeper.declareHuman(session_id, undefined, req.body.cwd);
    if (!declared.ok) {
      log('keeper', 'info', `manual declaration refused: ${String(session_id).slice(0, 8)} is not declared human`, { detail: declared.reason });
      return res.status(409).json({ error: declared.reason, session_id });
    }
    log('keeper', 'info', `manual declaration: ${String(session_id).slice(0, 8)} is human`);
  } else if (kind !== undefined) {
    const ok = keeper.setKind(session_id, kind);
    if (!ok) return res.status(400).json({ error: 'invalid kind (agent, human or null)' });
    log('keeper', 'info', `manual declaration: ${String(session_id).slice(0, 8)} is ${kind ?? 'undeclared'}`);
  }
  res.json({ ok: true, session_id, ...(tier ? { tier } : {}), ...(kind !== undefined ? { kind } : {}) });
});

// GET /undertow/daemon-config — View current daemon configuration
app.get('/undertow/daemon-config', async (req, res) => {
  const config = await loadConfig();
  res.json(config);
});

// POST /undertow/daemon-config/:daemon — Update daemon configuration
app.post('/undertow/daemon-config/:daemon', async (req, res) => {
  try {
    const config = await loadConfig();
    const daemonName = req.params.daemon;
    if (!config.daemons[daemonName]) {
      config.daemons[daemonName] = {};
    }
    Object.assign(config.daemons[daemonName], req.body);
    await writeFile(
      join(__dirname, 'daemon-config.json'),
      JSON.stringify(config, null, 2)
    );
    log('config', 'info', `daemon config updated: ${daemonName}`, { detail: JSON.stringify(req.body) });
    res.json({ status: 'ok', config: config.daemons[daemonName] });
  } catch (e) {
    log('config', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /undertow/health — Graph health metrics (from GRAPH_THEORY.md research)
app.get('/undertow/health', async (req, res) => {
  try {
    const [neuronCount, synapseCount, diversityCheck, communityHealth, ageDistribution, growthRatio, topRetrieved, pursuitDays] = await Promise.all([
      runCypher('MATCH (n:Neuron) WHERE n.namespace IS NULL AND n.superseded IS NULL RETURN count(n) AS count'),
      runCypher('MATCH (n:Neuron)-[s:SYNAPSE]->(m:Neuron) WHERE n.namespace IS NULL AND n.superseded IS NULL AND m.namespace IS NULL AND m.superseded IS NULL RETURN count(s) AS count'),
      // Filter bubble check: are top neurons dominating retrievals?
      runCypher(`
        MATCH (n:Neuron) WHERE n.times_surfaced > 0
        WITH n ORDER BY n.times_surfaced DESC
        WITH collect(n.times_surfaced) AS surfacedList, sum(n.times_surfaced) AS totalSurfaced
        WITH surfacedList, totalSurfaced,
             reduce(s = 0, x IN surfacedList[..toInteger(size(surfacedList) * 0.1) + 1] | s + x) AS top10pctSurfaced
        RETURN totalSurfaced, top10pctSurfaced,
               CASE WHEN totalSurfaced > 0 THEN toFloat(top10pctSurfaced) / totalSurfaced ELSE 0 END AS concentration
      `).catch(() => [{ totalSurfaced: 0, top10pctSurfaced: 0, concentration: 0 }]),
      // Community health
      runCypher(`
        MATCH (n:Neuron) WHERE n.community_id IS NOT NULL
        WITH n.community_id AS cid, count(n) AS members
        RETURN count(cid) AS communities, avg(members) AS avgSize,
               min(members) AS smallest, max(members) AS largest
      `).catch(() => [{ communities: 0, avgSize: 0, smallest: 0, largest: 0 }]),
      // Age distribution
      runCypher(`
        MATCH (n:Neuron) WHERE n.namespace IS NULL AND n.superseded IS NULL
        WITH CASE
          WHEN n.created_at > datetime() - duration('P7D') THEN 'last_7_days'
          WHEN n.created_at > datetime() - duration('P30D') THEN 'last_30_days'
          WHEN n.created_at > datetime() - duration('P90D') THEN 'last_90_days'
          ELSE 'older'
        END AS age_bucket, count(n) AS count
        RETURN age_bucket, count ORDER BY count DESC
      `).catch(() => []),
      // Growth ratio, ALL TIME: pursuits vs dismissals summed over every judged neuron.
      // Reported only; GRAPH_DYING is raised from the PursuitDay window below.
      runCypher(`
        MATCH (n:Neuron) WHERE n.times_pursued > 0 OR n.times_dismissed > 0
        RETURN sum(n.times_pursued) AS totalPursued,
               sum(n.times_dismissed) AS totalDismissed,
               CASE WHEN sum(n.times_dismissed) > 0
                 THEN toFloat(sum(n.times_pursued)) / sum(n.times_dismissed) ELSE 0 END AS ratio
      `).catch(() => [{ totalPursued: 0, totalDismissed: 0, ratio: 0 }]),
      // Most retrieved neurons (filter bubble candidates)
      runCypher(`
        MATCH (n:Neuron) WHERE n.times_surfaced > 3
        RETURN n.name, n.times_surfaced, n.times_pursued, n.times_dismissed
        ORDER BY n.times_surfaced DESC LIMIT 10
      `).catch(() => []),
      // Per-day pursuit/dismissal counters for the recent window
      runCypher(`
        MATCH (d:PursuitDay) WHERE d.date >= $since
        RETURN d.date AS date, d.pursued AS pursued, d.dismissed AS dismissed
      `, { since: windowStart() }).catch(e => { log('health', 'error', `PursuitDay query failed: ${e.message}`); return null; })
    ]);

    const concentration = diversityCheck[0]?.concentration || 0;
    const alerts = [];
    const embeddingStatus = getEmbeddingStatus();
    if (embeddingStatus.state === 'degraded') alerts.push('EMBEDDINGS_DEGRADED: ' + embeddingStatus.reason + ' (' + embeddingStatus.failedCalls + ' failed call(s)); vector search is falling back to keywords; details are in the service log');
    if (concentration > 0.8) alerts.push('FILTER_BUBBLE: top 10% of neurons account for >' + Math.round(concentration * 100) + '% of retrievals');
    const window = pursuitWindow(pursuitDays);
    if (window.status === 'GRAPH_DYING') alerts.push('GRAPH_DYING: pursuit/dismissal ratio over the last ' + window.days + ' days is ' + window.ratio.toFixed(2) + ' (healthy > 1.0)');
    if ((communityHealth[0]?.communities || 0) < 3) alerts.push('LOW_DIVERSITY: only ' + (communityHealth[0]?.communities || 0) + ' communities detected');

    // Unwrap Neo4j integers
    const unwrap = v => (v && typeof v === 'object' && 'low' in v) ? v.low : v;
    const unwrapObj = obj => {
      if (!obj) return obj;
      const out = {};
      for (const [k, v] of Object.entries(obj)) out[k] = unwrap(v);
      return out;
    };

    res.json({
      neurons: unwrap(neuronCount[0]?.count),
      synapses: unwrap(synapseCount[0]?.count),
      diversity: {
        concentration: unwrap(concentration),
        status: unwrap(concentration) > 0.8 ? 'FILTER_BUBBLE' : unwrap(concentration) > 0.5 ? 'WATCH' : 'HEALTHY'
      },
      communities: unwrapObj(communityHealth[0]),
      ageDistribution: ageDistribution.map(unwrapObj),
      // totalPursued / totalDismissed / ratio are all-time; window is the last 30 days.
      growthRatio: { ...unwrapObj(growthRatio[0]), window },
      topRetrieved: topRetrieved.map(unwrapObj),
      alerts,
      // HEALTHY needs evidence: with no alert but a window that is thin or
      // unreadable, the pursuit ratio is not known, so the status says so.
      status: alerts.length > 0 ? 'NEEDS_ATTENTION' : window.status === 'HEALTHY' ? 'HEALTHY' : 'UNKNOWN'
    });
  } catch (e) {
    log('health', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /undertow/logs — View recent log entries
app.get('/undertow/logs', async (req, res) => {
  const lines = parseInt(req.query.lines) || 50;
  const level = req.query.level; // optional filter: info, warn, error
  try {
    const logFile = join(LOG_DIR, `undertow-${new Date().toISOString().split('T')[0]}.log`);
    const content = await readFile(logFile, 'utf8').catch(() => '');
    let entries = content.trim().split('\n').filter(Boolean);

    if (level) {
      entries = entries.filter(line => {
        try { return JSON.parse(line).level === level; } catch { return false; }
      });
    }

    entries = entries.slice(-lines);
    const parsed = entries.map(line => { try { return JSON.parse(line); } catch { return { raw: line }; } });
    res.json({ count: parsed.length, entries: parsed });
  } catch (e) {
    log('logs', 'error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// --- MCP endpoint (/mcp) ---
// Tools call this service's own routes over loopback, so they get exactly the
// same validation and behavior as any HTTP caller.
function loopbackBaseUrl() {
  const addr = httpServer.address();
  let host = addr.address;
  if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';
  if (host.includes(':')) host = `[${host}]`;
  return `http://${host}:${addr.port}`;
}
mountMcp(app, {
  dispatch: createHttpDispatch(loopbackBaseUrl, {
    headers: API_TOKEN ? { Authorization: `Bearer ${API_TOKEN}` } : {}
  }),
  allowMutations: MCP_ALLOW_MUTATIONS,
  log
});

// --- Startup ---
const httpServer = app.listen(PORT, HOST, async () => {
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !API_TOKEN) {
    log('startup', 'warn', `listening on ${HOST} without UNDERTOW_API_TOKEN — anyone who can reach this port can read and modify memory`);
  }
  // Local embeddings: load the model now so a missing/unreachable model is one
  // loud startup error (and /health shows it), not a silent per-query null.
  initEmbeddings({ log: (msg) => log('startup', 'error', msg) });
  // Embedding failures and recoveries go to the service log, not only stderr.
  setEmbeddingReporter((msg, level = 'error') => log('embeddings', level, msg));
  try {
    await runCypher('RETURN 1');
    const daemonCfg = await loadConfig();
    keeper.init({ log, daemonConfig: daemonCfg.daemons?.keeper });
    await ensurePursuitDayConstraint({ runCypher, log });
    const enabledDaemons = Object.entries(daemonCfg.daemons || {})
      .filter(([, v]) => v.enabled)
      .map(([k]) => k);
    log('startup', 'info', `Undertow online — ${HOST}:${PORT} — Neo4j connected — daemons: ${enabledDaemons.join(', ') || 'none'}`);
    // Embedding sanity: a provider/index dimension mismatch makes vector search
    // silently miss everything, presenting as "recall is a bit weak" rather
    // than "retrieval is dead". One loud boot-time line prevents that.
    try {
      const info = getProviderInfo();
      const idx = await runCypher(
        `SHOW INDEXES YIELD name, options WHERE name = 'neuron_embedding' RETURN options`
      );
      const indexDims = idx[0]?.options?.indexConfig?.['vector.dimensions'];
      const dims = typeof indexDims?.toNumber === 'function' ? indexDims.toNumber() : Number(indexDims);
      if (idx.length && dims && dims !== info.dims) {
        log('startup', 'error', `EMBEDDING DIMENSION MISMATCH: neuron_embedding index is ${dims}-dim but provider ${info.provider} (${info.model}) emits ${info.dims}-dim — vector search will silently miss everything. Run: node switch-embeddings.js`);
      }
      // Live graph only: other namespaces and archived versions are not searched by live recall.
      const { total, embedded } = await embeddingCoverage(runCypher);
      if (total > 0 && embedded === 0) {
        log('startup', 'error', `NO EMBEDDED NEURONS: ${total} live neurons, zero have embeddings — vector search is returning nothing. Run: node backfill-embeddings.js`);
      } else if (total > 0 && (total - embedded) / total > 0.1) {
        log('startup', 'warn', `NEURONS WITHOUT EMBEDDINGS: ${total - embedded} of ${total} have none and cannot be found by vector search. Run: node backfill-embeddings.js`);
      }
      // One real call at boot, so /health tells the truth about the provider
      // within seconds instead of saying "untested" until the first query.
      if (embeddingsAvailable()) getEmbedding('undertow startup probe').catch(() => {});
    } catch (e) {
      log('startup', 'warn', `embedding sanity check skipped: ${e.message}`);
    }
    try {
      vaultwatch.start({ runCypher, embedNeuron, log });
    } catch (e) {
      log('vault', 'warn', `vaultwatch startup failed: ${e.message}`);
    }
  } catch (e) {
    log('startup', 'error', `Neo4j connection failed: ${e.message}. Make sure Docker container is running.`);
  }
});
