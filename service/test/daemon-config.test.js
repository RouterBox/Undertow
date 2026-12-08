// Daemon configuration: shipped defaults (daemon-config.default.json, tracked,
// never written) overridden key by key by an install's own settings
// (daemon-config.json, untracked, the only file the service writes).
// Real files in a temp dir: no database, no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import keeper from '../daemons/keeper.js';
import { resetRosterCache } from '../agent-roster.js';
import { loadConfig, saveDaemonConfig, mergeConfig, getDaemonConfig, isDaemonEnabled, DEFAULT_CONFIG_PATH, LOCAL_CONFIG_PATH } from '../daemons/loader.js';

const DEFAULTS = {
  daemons: {
    spider: { enabled: true, similarityThreshold: 0.6, maxNewEdgesPerRun: 50 },
    keeper: { enabled: true, cwdRules: [], promoteAfterTurns: 3 },
    gobble: { skipCommandPatterns: [] },
  },
  reservedNamespaces: [],
  global: { maxDaemonConcurrency: 3, logDaemonActivity: true },
};

function fixture(local) {
  const dir = mkdtempSync(join(tmpdir(), 'undertow-config-'));
  const defaultPath = join(dir, 'daemon-config.default.json');
  const localPath = join(dir, 'daemon-config.json');
  writeFileSync(defaultPath, JSON.stringify(DEFAULTS, null, 2));
  if (local !== undefined) writeFileSync(localPath, typeof local === 'string' ? local : JSON.stringify(local, null, 2));
  return { dir, defaultPath, localPath, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// Collect console.warn lines while fn runs.
async function warnings(fn) {
  const lines = [];
  const orig = console.warn;
  console.warn = (...a) => { lines.push(a.join(' ')); };
  try { await fn(); } finally { console.warn = orig; }
  return lines;
}

test('with no local file the shipped defaults apply, and loading writes nothing', async () => {
  const f = fixture();
  try {
    const c = await loadConfig(f);
    assert.deepEqual(c, DEFAULTS);
    assert.equal(existsSync(f.localPath), false);
    assert.equal(getDaemonConfig('spider').similarityThreshold, 0.6);
  } finally { f.done(); }
});

test('the local file overrides the defaults key by key, not daemon by daemon', async () => {
  const f = fixture({ daemons: { spider: { similarityThreshold: 0.8 }, keeper: { cwdRules: [{ pattern: 'ci-runner', tier: 'drone' }] } }, global: { maxDaemonConcurrency: 1 } });
  try {
    const c = await loadConfig(f);
    assert.deepEqual(c.daemons.spider, { enabled: true, similarityThreshold: 0.8, maxNewEdgesPerRun: 50 });
    assert.deepEqual(c.daemons.keeper.cwdRules, [{ pattern: 'ci-runner', tier: 'drone' }], 'an array is replaced whole');
    assert.equal(c.daemons.keeper.promoteAfterTurns, 3);
    assert.deepEqual(c.global, { maxDaemonConcurrency: 1, logDaemonActivity: true });
    assert.deepEqual(c.reservedNamespaces, []);
  } finally { f.done(); }
});

test('a key in neither file is simply absent, so the daemon falls back to its code default', async () => {
  const f = fixture({ daemons: { spider: { enabled: false } } });
  try {
    const c = await loadConfig(f);
    assert.equal('someNewOptInKey' in c.daemons.spider, false);
    assert.equal(c.daemons.spider.someNewOptInKey ?? 'code default', 'code default');
    assert.equal(isDaemonEnabled('spider'), false);
    // A daemon with no section in either file reads as not configured.
    assert.deepEqual(getDaemonConfig('no-such-daemon'), { enabled: false });
  } finally { f.done(); }
});

test('a full copy of an older config used as the local file keeps every one of its values', async () => {
  // An install upgraded from the single-file layout keeps its whole old file as the local file.
  const old = { daemons: { spider: { enabled: true, similarityThreshold: 0.5, maxNewEdgesPerRun: 10, legacyKey: true }, wonder: { enabled: false, model: 'ignored' } }, reservedNamespaces: ['team-a'], global: { maxDaemonConcurrency: 2 } };
  const f = fixture(old);
  try {
    const c = await loadConfig(f);
    assert.deepEqual(c.daemons.spider, old.daemons.spider);
    assert.deepEqual(c.daemons.wonder, old.daemons.wonder);
    assert.deepEqual(c.reservedNamespaces, ['team-a']);
    assert.equal(c.daemons.keeper.promoteAfterTurns, 3, 'a daemon the old file lacks comes from the defaults');
  } finally { f.done(); }
});

test('POST settings go to the local file only: the keys sent, nothing else, and the defaults file is untouched', async () => {
  const f = fixture();
  try {
    const before = readFileSync(f.defaultPath, 'utf8');
    const c = await saveDaemonConfig('spider', { similarityThreshold: 0.75 }, f);
    assert.equal(readFileSync(f.defaultPath, 'utf8'), before, 'defaults file not written');
    assert.deepEqual(JSON.parse(readFileSync(f.localPath, 'utf8')), { daemons: { spider: { similarityThreshold: 0.75 } } }, 'only the changed key is stored');
    assert.equal(c.daemons.spider.similarityThreshold, 0.75);
    assert.equal(c.daemons.spider.maxNewEdgesPerRun, 50);
    assert.equal(getDaemonConfig('spider').similarityThreshold, 0.75, 'in effect at once');
    // A second change keeps the first and whatever else the local file holds.
    await saveDaemonConfig('keeper', { promoteAfterTurns: 5 }, f);
    await saveDaemonConfig('spider', { enabled: false }, f);
    assert.deepEqual(JSON.parse(readFileSync(f.localPath, 'utf8')), { daemons: { spider: { similarityThreshold: 0.75, enabled: false }, keeper: { promoteAfterTurns: 5 } } });
  } finally { f.done(); }
});

test('a local file that is not valid JSON is ignored with one warning (defaults apply), and is never overwritten', async () => {
  const broken = '{ "daemons": { "spider": { "enabled": false }\n<<<<<<< HEAD\n';
  const f = fixture(broken);
  try {
    let c;
    const lines = await warnings(async () => { c = await loadConfig(f); await loadConfig(f); });
    assert.deepEqual(c, DEFAULTS, 'the defaults, not an empty config');
    assert.equal(lines.length, 1, 'one warning, not one per load');
    assert.match(lines[0], /not valid JSON/);
    assert.match(lines[0], /IGNORED/);
    await assert.rejects(() => saveDaemonConfig('spider', { enabled: true }, f), /not valid JSON/);
    assert.equal(readFileSync(f.localPath, 'utf8'), broken, 'the broken file is left for the operator to repair');
  } finally { f.done(); }
});

test('settings must be a JSON object', async () => {
  const f = fixture();
  try {
    await assert.rejects(() => saveDaemonConfig('spider', ['x'], f), /JSON object/);
    await assert.rejects(() => saveDaemonConfig('spider', 'enabled', f), /JSON object/);
    assert.equal(existsSync(f.localPath), false);
  } finally { f.done(); }
});

test('mergeConfig tolerates missing or malformed sections', () => {
  assert.deepEqual(mergeConfig(null, null), { daemons: {}, global: {} });
  assert.deepEqual(mergeConfig({ daemons: { a: { x: 1 } } }, { daemons: 'nope', global: [] }), { daemons: { a: { x: 1 } }, global: {} });
  assert.deepEqual(mergeConfig({ daemons: { a: { x: 1 } } }, { daemons: { a: null, b: { y: 2 } } }).daemons, { a: { x: 1 }, b: { y: 2 } });
});

test('the shipped defaults file parses, holds no dead keys, and a test run has no local file', async () => {
  const shipped = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  assert.equal(LOCAL_CONFIG_PATH, process.env.UNDERTOW_DAEMON_CONFIG || null, 'a test run never reads an install\'s own settings');
  // wonder.model was never read by any code: the model comes from UNDERTOW_SUMMARIZE_MODEL.
  assert.equal('model' in shipped.daemons.wonder, false);
  // Gobble's skip list ships empty.
  assert.deepEqual(shipped.daemons.gobble.skipCommandPatterns, []);
  // Agent sessions are off as shipped.
  assert.deepEqual(shipped.daemons.keeper.agentRosters, []);
  assert.deepEqual(shipped.daemons.keeper.agentCwdPatterns, []);
  const c = await loadConfig();
  assert.deepEqual(c.daemons.wonder, shipped.daemons.wonder);
});

test('the shipped defaults, as merged, leave agent sessions off and count every roster entry whatever its kind', async () => {
  const c = await loadConfig({ defaultPath: DEFAULT_CONFIG_PATH, localPath: null });
  const k = c.daemons.keeper;
  assert.deepEqual([k.agentRosters, k.agentRosterKinds, k.agentCwdPatterns], [[], [], []]);
  // The Keeper on that merged config, plus a roster: an entry of any kind is an agent session.
  resetRosterCache();
  keeper.init({ daemonConfig: { ...k, agentRosters: ['http://roster.test/'] } });
  try {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ sessions: [{ session_id: 'agent-1', kind: 'ci' }] }) });
    assert.equal(await keeper.askRoster('agent-1', fetchImpl), 'agent');
    assert.equal(keeper.isAgentSession('agent-1').agent, true);
  } finally {
    resetRosterCache();
    keeper.init({ daemonConfig: {} });
  }
});
