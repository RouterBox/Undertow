// The backfill script embeds the live graph only: no held neurons, no other
// namespaces, no archived versions. The database and the provider are stubbed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { backfill, isMainModule } from '../backfill-embeddings.js';

const SERVICE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(SERVICE_DIR, 'backfill-embeddings.js');
const SCRIPT_URL = pathToFileURL(SCRIPT).href;

// A link to the service directory under a temp dir: a junction on Windows (no
// elevation needed), a symlink elsewhere. Returns null where one cannot be made.
function linkToServiceDir(t) {
  const holder = mkdtempSync(join(tmpdir(), 'undertow-backfill-'));
  const link = join(holder, 'service-link');
  try {
    symlinkSync(SERVICE_DIR, link, 'junction');
  } catch {
    rmdirSync(holder);
    return null;
  }
  // Remove the link itself, never what it points to.
  t.after(() => {
    try { unlinkSync(link); } catch { try { rmdirSync(link); } catch {} }
    try { rmdirSync(holder); } catch {}
  });
  return link;
}

// Start the script as a user would. Every setting it needs is given here, so
// an install's own .env is not used, and the database address is a closed
// loopback port: a script that runs gets as far as failing to connect (exit 1),
// one that mistakes itself for an import does nothing (exit 0, no output).
function start(scriptArg, cwd = SERVICE_DIR) {
  return spawnSync(process.execPath, [scriptArg, '--dry-run'], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USER: 'neo4j', NEO4J_PASS: 'not-a-real-password',
      EMBEDDINGS_PROVIDER: 'gemini', GEMINI_API_KEY: 'not-a-real-key',
    },
  });
}

const ran = (r) => r.status === 1 && /Failed to connect|ECONNREFUSED/.test(r.stderr);

test('the script runs when started by its plain path', () => {
  assert.ok(ran(start(SCRIPT)));
});

test('the script runs when started without its extension', () => {
  assert.ok(ran(start('backfill-embeddings')));
  assert.ok(ran(start(SCRIPT.replace(/\.js$/, ''))));
});

test('the script runs when started through a link to its directory', (t) => {
  const link = linkToServiceDir(t);
  if (!link) return t.skip('cannot create a symlink or junction here');
  assert.ok(ran(start(join(link, 'backfill-embeddings.js'))));
  assert.ok(ran(start('backfill-embeddings.js', link)));
});

test('the script runs when its path is given in another letter case (Windows)', (t) => {
  if (process.platform !== 'win32') return t.skip('case-sensitive file systems have one spelling');
  // The directory only: node reads the module type from the extension as typed.
  assert.ok(ran(start(join(SERVICE_DIR.toUpperCase(), 'backfill-embeddings.js'))));
  assert.ok(ran(start(join(SERVICE_DIR.toLowerCase(), 'backfill-embeddings.js'))));
});

test('isMainModule: true for the script itself, false for an import or no script', (t) => {
  assert.equal(isMainModule(SCRIPT, SCRIPT_URL), true);
  assert.equal(isMainModule(SCRIPT.replace(/\.js$/, ''), SCRIPT_URL), true);
  assert.equal(isMainModule(undefined, SCRIPT_URL), false);
  assert.equal(isMainModule('', SCRIPT_URL), false);
  assert.equal(isMainModule(fileURLToPath(import.meta.url), SCRIPT_URL), false, 'another script imported it');
  assert.equal(isMainModule(join(SERVICE_DIR, 'no-such-script'), SCRIPT_URL), false);
  const link = linkToServiceDir(t);
  if (link) assert.equal(isMainModule(join(link, 'backfill-embeddings.js'), SCRIPT_URL), true);
});

const LIVE_RE = /\(\(\$ns IS NULL AND n\.namespace IS NULL\) OR n\.namespace = \$ns\) AND n\.superseded IS NULL/;

function harness({ names = ['a', 'b', 'c'], embed = async (texts) => texts.map(() => [0.1, 0.2]) } = {}) {
  const pending = [...names];
  const calls = [];
  const runCypher = async (q, p) => {
    calls.push({ q, p });
    if (/count\(n\) AS count/.test(q)) return [{ count: pending.length }];
    if (/LIMIT \$limit/.test(q)) return pending.slice(0, Number(p.limit)).map(name => ({ name, flash: 'f', body: '' }));
    if (/SET n\.embedding/.test(q)) pending.splice(pending.indexOf(p.name), 1);
    return [];
  };
  return { calls, runCypher, embed, pending };
}

test('every statement is limited to the live graph', async () => {
  const h = harness();
  const r = await backfill({ runCypher: h.runCypher, embed: h.embed, batchSize: 2, pauseMs: 0, log: () => {} });
  assert.deepEqual(r, { total: 3, processed: 3, failed: 0 });
  assert.ok(h.calls.length >= 6);
  for (const c of h.calls) {
    assert.match(c.q, LIVE_RE, 'filters to the NULL namespace and current versions');
    assert.equal(c.p.ns, null, 'the live graph, never a named namespace');
  }
  assert.equal(h.calls.filter(c => /SET n\.embedding/.test(c.q)).length, 3, 'the write is filtered too, not only the reads');
});

test('a dry run counts and writes nothing', async () => {
  const h = harness();
  const r = await backfill({ runCypher: h.runCypher, embed: h.embed, dryRun: true, log: () => {} });
  assert.deepEqual(r, { total: 3, processed: 0, failed: 0 });
  assert.equal(h.calls.length, 1);
});

test('a provider that embeds nothing ends the run instead of repeating the batch', async () => {
  const h = harness({ embed: async (texts) => texts.map(() => null) });
  const r = await backfill({ runCypher: h.runCypher, embed: h.embed, batchSize: 2, pauseMs: 0, log: () => {} });
  assert.deepEqual(r, { total: 3, processed: 0, failed: 2 });
});
