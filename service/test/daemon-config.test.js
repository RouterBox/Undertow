// Daemon configuration: shipped defaults (daemon-config.default.json, tracked,
// never written) overridden key by key by an install's own settings
// (daemon-config.json, untracked, the only file the service writes).
// Real files in a temp dir: no database, no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

import keeper from '../daemons/keeper.js';
import { resetRosterCache } from '../agent-roster.js';
import { loadConfig, saveDaemonConfig, mergeConfig, getDaemonConfig, isDaemonEnabled, getConfigProblems, BUILT_IN_DEFAULTS, DEFAULT_CONFIG_PATH, LOCAL_CONFIG_PATH } from '../daemons/loader.js';
import { createDaemonConfigRoute } from '../daemon-config-route.js';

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

test('the shipped defaults name the keys the code reads: pruning off under its current key, and no retired key', () => {
  const shipped = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  const { spider, prowler } = shipped.daemons;
  assert.equal('pruneEnabled' in spider, false, 'the retired switch is not shipped (Spider warns when it is set)');
  assert.equal(spider.pruneUnusedNeurons, false, 'pruning ships switched off');
  assert.deepEqual([spider.pruneThreshold, spider.pruneMinAge, spider.pruneMinSurfaced, spider.pruneMinDismissed], [5, 30, 5, 3]);
  assert.equal(spider.runLockStaleMinutes, 360);
  assert.equal('swarmLexicon' in prowler, false);
  assert.deepEqual(prowler.privateTerms, []);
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

// Collect console.error lines while fn runs.
async function errors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(' ')); };
  try { await fn(); } finally { console.error = orig; }
  return lines;
}

test('saves that overlap are applied one after another: none is lost, and the file is replaced in one step', async () => {
  const f = fixture();
  try {
    await Promise.all([
      saveDaemonConfig('spider', { similarityThreshold: 0.7 }, f),
      saveDaemonConfig('keeper', { promoteAfterTurns: 5 }, f),
      saveDaemonConfig('gobble', { skipCommandPatterns: ['secret'] }, f),
      saveDaemonConfig('spider', { maxNewEdgesPerRun: 10 }, f),
    ]);
    assert.deepEqual(JSON.parse(readFileSync(f.localPath, 'utf8')), {
      daemons: {
        spider: { similarityThreshold: 0.7, maxNewEdgesPerRun: 10 },
        keeper: { promoteAfterTurns: 5 },
        gobble: { skipCommandPatterns: ['secret'] },
      },
    });
    assert.deepEqual(readdirSync(f.dir).sort(), ['daemon-config.default.json', 'daemon-config.json'], 'no temporary file is left behind');
    // A save that fails does not block the ones after it.
    await assert.rejects(() => saveDaemonConfig('spider', null, f));
    writeFileSync(f.localPath, '{ broken');
    await assert.rejects(() => saveDaemonConfig('spider', { enabled: false }, f), /not valid JSON/);
    rmSync(f.localPath);
    await saveDaemonConfig('spider', { enabled: false }, f);
    assert.deepEqual(JSON.parse(readFileSync(f.localPath, 'utf8')), { daemons: { spider: { enabled: false } } });
  } finally { f.done(); }
});

test('a defaults file that is missing or unreadable leaves every daemon on its built-in defaults, and says so as an error that names the file', async () => {
  for (const damage of ['malformed', 'missing']) {
    const f = fixture({ daemons: { keeper: { promoteAfterTurns: 5 } } });
    try {
      if (damage === 'malformed') writeFileSync(f.defaultPath, '{ "daemons": '); else rmSync(f.defaultPath);
      const lines = await errors(() => loadConfig(f));
      assert.equal(lines.length, 1, damage);
      assert.ok(lines[0].includes(f.defaultPath), 'the line names the file');
      assert.match(lines[0], /DAEMON DEFAULTS NOT LOADED/);
      assert.match(lines[0], /Every daemon runs on the defaults in its own code/);
      // What the line says is what happens: nothing is switched off by the damage.
      for (const name of ['keeper', 'spider', 'impulse', 'wonder', 'prowler', 'janitor']) {
        assert.equal(getDaemonConfig(name).enabled, true, `${damage}: ${name} still runs`);
        assert.equal(isDaemonEnabled(name), true);
      }
      assert.equal(getDaemonConfig('vaultwatch').enabled, false, 'a daemon that ships switched off stays off');
      assert.equal(getDaemonConfig('keeper').promoteAfterTurns, 5, 'the local settings still apply on top');
      assert.equal(getDaemonConfig('spider').similarityThreshold, undefined, 'other keys come from the daemon\'s own code');
      // Reported for the service log at every start, not only once on the console.
      await loadConfig(f);
      const problems = getConfigProblems();
      assert.equal(problems.length, 1);
      assert.equal(problems[0].level, 'error');
      assert.ok(problems[0].message.includes(f.defaultPath));
    } finally { f.done(); }
  }
  // A good load clears the report.
  const ok = fixture();
  try { await loadConfig(ok); assert.deepEqual(getConfigProblems(), []); } finally { ok.done(); }
});

test('the built-in defaults switch on the same daemons as the shipped file', () => {
  const shipped = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  assert.deepEqual(Object.keys(BUILT_IN_DEFAULTS.daemons).sort(), Object.keys(shipped.daemons).sort());
  for (const [name, block] of Object.entries(shipped.daemons)) {
    assert.equal(BUILT_IN_DEFAULTS.daemons[name].enabled, block.enabled, name);
  }
});

test('the merge is one level deep, and a block of the local file that is not an object is ignored with a warning', async () => {
  const f = fixture({ daemons: { spider: 'off', keeper: { cwdRules: [{ pattern: 'ci', tier: 'drone' }] }, gobble: ['x'] }, global: 3 });
  try {
    const lines = await warnings(() => loadConfig(f));
    assert.equal(lines.length, 3);
    assert.ok(lines.some(l => /"daemons\.spider" in .* is not a JSON object: it is IGNORED/.test(l)));
    assert.ok(lines.some(l => /"daemons\.gobble"/.test(l)));
    assert.ok(lines.some(l => /"global" in /.test(l)));
    assert.deepEqual(getConfigProblems().map(p => p.level), ['warn', 'warn', 'warn']);
    assert.deepEqual(getDaemonConfig('spider'), DEFAULTS.daemons.spider, 'the defaults for that daemon apply');
    assert.deepEqual(getDaemonConfig('keeper').cwdRules, [{ pattern: 'ci', tier: 'drone' }]);
    // One level: a POST of a list replaces the list, it does not add to it.
    await saveDaemonConfig('keeper', { cwdRules: [{ pattern: 'nightly', tier: 'off' }] }, f);
    assert.deepEqual(getDaemonConfig('keeper').cwdRules, [{ pattern: 'nightly', tier: 'off' }]);
  } finally { f.done(); }
});

test('every daemon whose settings the code reads can be changed', async () => {
  const dir = fileURLToPath(new URL('..', import.meta.url));
  const files = [...readdirSync(dir).map(n => join(dir, n)), ...readdirSync(join(dir, 'daemons')).map(n => join(dir, 'daemons', n))].filter(n => n.endsWith('.js'));
  const names = new Set(files.flatMap(n => [...readFileSync(n, 'utf8').matchAll(/(?:isDaemonEnabled|getDaemonConfig)\('([a-z]+)'\)/g)].map(m => m[1])));
  assert.ok(names.size >= 9 && names.has('dreamer'), [...names].join());
  const f = fixture();
  try {
    for (const name of names) await saveDaemonConfig(name, { probe: 1 }, { ...f, defaultPath: DEFAULT_CONFIG_PATH });
  } finally { f.done(); }
});

test('POST daemon-config: a name that is not a daemon is answered 400 and nothing is written', async () => {
  const f = fixture();
  const route = createDaemonConfigRoute({ log: () => {}, paths: f });
  try {
    for (const daemon of ['__proto__', 'constructor', 'prototype', 'toString', 'spidr']) {
      const out = { status: 200, json: null };
      const res = { status(code) { out.status = code; return res; }, json(payload) { out.json = payload; return res; } };
      await route({ params: { daemon }, body: { enabled: true } }, res);
      assert.equal(out.status, 400, daemon);
      assert.match(out.json.error, /unknown daemon/);
    }
    assert.equal(existsSync(f.localPath), false, 'nothing was written');
    assert.equal({}.enabled, undefined);
  } finally { f.done(); }
});

test('POST daemon-config: a body that is not a JSON object is answered 400, a valid one is saved, a broken local file is a 500', async () => {
  const f = fixture();
  const logs = [];
  const route = createDaemonConfigRoute({ log: (endpoint, level, message) => logs.push({ level, message }), paths: f });
  const post = async (body) => {
    const out = { status: 200, json: null };
    const res = { status(code) { out.status = code; return res; }, json(payload) { out.json = payload; return res; } };
    await route({ params: { daemon: 'spider' }, body }, res);
    return out;
  };
  try {
    for (const body of [['enabled'], 'enabled', 7, null, undefined]) {
      const r = await post(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.json.error, /must be a JSON object/);
    }
    assert.equal(existsSync(f.localPath), false, 'nothing was written');
    assert.ok(logs.every(l => l.level === 'warn'));
    const ok = await post({ similarityThreshold: 0.9 });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { status: 'ok', config: { enabled: true, similarityThreshold: 0.9, maxNewEdgesPerRun: 50 } });
    writeFileSync(f.localPath, '{ broken');
    assert.equal((await post({ enabled: false })).status, 500);
  } finally { f.done(); }
});

test('a defaults file that parses but has no daemons object, or a block that is not an object, is reported and replaced by the built-in defaults', async () => {
  for (const content of ['{}', '{"daemons": []}', '{"daemons": "all", "global": {}}']) {
    const f = fixture({ daemons: { keeper: { promoteAfterTurns: 5 } } });
    try {
      writeFileSync(f.defaultPath, content);
      const lines = await errors(() => loadConfig(f));
      assert.equal(lines.length, 1, content);
      assert.match(lines[0], /DAEMON DEFAULTS NOT LOADED: .* has no "daemons" object/);
      assert.ok(lines[0].includes(f.defaultPath));
      assert.deepEqual(getConfigProblems().map(p => p.level), ['error']);
      for (const name of ['keeper', 'spider', 'impulse']) assert.equal(isDaemonEnabled(name) && getDaemonConfig(name).enabled, true, `${content}: ${name} still runs`);
      assert.equal(getDaemonConfig('vaultwatch').enabled, false);
      assert.equal(getDaemonConfig('keeper').promoteAfterTurns, 5);
    } finally { f.done(); }
  }
  // One damaged block: that daemon falls back, the others keep the file's values.
  const f = fixture();
  try {
    writeFileSync(f.defaultPath, JSON.stringify({ ...DEFAULTS, daemons: { ...DEFAULTS.daemons, keeper: null, janitor: 'on' } }));
    const lines = await errors(() => loadConfig(f));
    assert.equal(lines.length, 2);
    assert.ok(lines.some(l => /DAEMON DEFAULTS DAMAGED: "daemons\.keeper" in /.test(l) && l.includes(f.defaultPath)));
    assert.ok(lines.some(l => /"daemons\.janitor"/.test(l)));
    assert.deepEqual(getDaemonConfig('keeper'), { enabled: true });
    assert.deepEqual(getDaemonConfig('janitor'), { enabled: true });
    assert.deepEqual(getDaemonConfig('spider'), DEFAULTS.daemons.spider);
    assert.equal(getConfigProblems().length, 2);
  } finally { f.done(); }
});
