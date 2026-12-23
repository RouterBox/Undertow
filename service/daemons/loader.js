// loader.js — daemon configuration
//
// Two files, merged at load:
//
//   daemon-config.default.json  the shipped defaults. Tracked in git; the
//                               service never writes it. Do not edit it: an
//                               update replaces it.
//   daemon-config.json          this install's own settings. Not tracked
//                               (gitignored), optional, and the only file the
//                               service writes (POST /undertow/daemon-config/:daemon).
//                               It needs only the keys that differ from the
//                               defaults.
//
// The local file overrides the defaults key by key: inside `daemons.<name>`
// and inside `global` each key is taken from the local file when it is there,
// otherwise from the defaults; any other top-level key (reservedNamespaces) is
// taken whole from the local file when it is there. A key that is in neither
// file falls back to the default in the daemon's own code.
//
// The merge is ONE LEVEL deep. A value that is itself an object or a list
// (keeper.cwdRules, gobble.skipCommandPatterns, ...) is replaced whole by the local
// one, never merged into: to change one entry of a list, write the whole list.
// The same goes for a POST: the keys sent replace those keys.
//
// If the defaults file is missing or unreadable, every daemon runs on the
// defaults in its own code, switched on or off as BUILT_IN_DEFAULTS says, and
// the problem is reported at every start (getConfigProblems). A block of the
// local file that is not an object is ignored and reported the same way.
//
// UNDERTOW_DAEMON_CONFIG overrides the path of the local file.

import { readFile, writeFile, rename, unlink } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_PATH = join(__dirname, '..', 'daemon-config.default.json');
// A test run must neither read nor write an install's local settings: unless
// the path is given explicitly, a test run has no local file. (Detected as in
// keeper.js: NODE_TEST_CONTEXT in a test child, --test in the runner itself.)
const IN_TEST_RUN = !!process.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test');
export const LOCAL_CONFIG_PATH = process.env.UNDERTOW_DAEMON_CONFIG || (IN_TEST_RUN ? null : join(__dirname, '..', 'daemon-config.json'));

// What applies when the defaults file cannot be read: which daemons run. Every
// other setting then comes from the daemon's own code. Kept equal to the
// `enabled` values of the shipped file (a test compares them).
export const BUILT_IN_DEFAULTS = Object.freeze({
  daemons: {
    impulse: { enabled: true }, dreamer: {}, gobble: {}, spider: { enabled: true }, wonder: { enabled: true },
    prowler: { enabled: true }, janitor: { enabled: true }, keeper: { enabled: true },
    tapestry: { enabled: true }, vaultwatch: { enabled: false },
  },
  global: {},
});

let config = null;
// What is wrong with the files as last loaded: [{ level, message }].
let problems = [];
const warned = new Set(); // on the console: one line per problem per process, not one per load

function report(level, message) {
  problems.push({ level, message });
  if (warned.has(message)) return;
  warned.add(message);
  (level === 'error' ? console.error : console.warn)(`[undertow] ${message}`);
}

/** The problems found when the config was last loaded, for the service log at startup: [{ level: 'error' | 'warn', message }]. */
export function getConfigProblems() {
  return problems.map(p => ({ ...p }));
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Read one config file. Returns { found, value, error }: a missing file is
 * { found: false }, a file that is not a JSON object is { found: true, error }.
 */
async function readConfigFile(path) {
  if (!path) return { found: false, value: null, error: null };
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { found: false, value: null, error: null };
    return { found: true, value: null, error: e.message };
  }
  try {
    const value = JSON.parse(raw);
    if (!isObject(value)) return { found: true, value: null, error: 'not a JSON object' };
    return { found: true, value, error: null };
  } catch (e) {
    return { found: true, value: null, error: e.message };
  }
}

/** Defaults overridden key by key by the local settings (see the top of this file). Pure. */
export function mergeConfig(defaults, local) {
  const d = isObject(defaults) ? defaults : {};
  const l = isObject(local) ? local : {};
  const out = { ...d, ...l, daemons: {}, global: { ...(isObject(d.global) ? d.global : {}), ...(isObject(l.global) ? l.global : {}) } };
  const dd = isObject(d.daemons) ? d.daemons : {};
  const ld = isObject(l.daemons) ? l.daemons : {};
  for (const name of new Set([...Object.keys(dd), ...Object.keys(ld)])) {
    out.daemons[name] = { ...(isObject(dd[name]) ? dd[name] : {}), ...(isObject(ld[name]) ? ld[name] : {}) };
  }
  return out;
}

/**
 * Load and merge both files. A defaults file that cannot be read is replaced
 * by BUILT_IN_DEFAULTS; a local file that cannot be parsed, or a block of it
 * that is not an object, is not used. Each is reported on the console (once
 * per process) and by getConfigProblems(); none is a silent fall back to
 * "every daemon unconfigured".
 */
export async function loadConfig({ defaultPath = DEFAULT_CONFIG_PATH, localPath = LOCAL_CONFIG_PATH } = {}) {
  problems = [];
  const defaults = await readConfigFile(defaultPath);
  const restore = 'until the file is restored (it is a tracked file: git checkout -- service/daemon-config.default.json)';
  let base = defaults.value;
  // Parsed, but without a `daemons` object, is as unusable as not parsed.
  const unusable = !defaults.found ? 'is missing' : defaults.error ? `could not be read (${defaults.error})` : !isObject(base.daemons) ? 'has no "daemons" object' : null;
  if (unusable) {
    report('error', `DAEMON DEFAULTS NOT LOADED: ${defaultPath} ${unusable}. Every daemon runs on the defaults in its own code ${restore}`);
    base = BUILT_IN_DEFAULTS;
  } else {
    for (const [name, block] of Object.entries(base.daemons)) {
      if (isObject(block)) continue;
      report('error', `DAEMON DEFAULTS DAMAGED: "daemons.${name}" in ${defaultPath} is not a JSON object. ${name} runs on the defaults in its own code ${restore}`);
      base = { ...base, daemons: { ...base.daemons, [name]: BUILT_IN_DEFAULTS.daemons[name] || {} } };
    }
  }
  const local = await readConfigFile(localPath);
  if (local.error) {
    report('warn', `local daemon settings in ${localPath} are not valid JSON (${local.error}): they are IGNORED and the shipped defaults apply until the file is fixed`);
  }
  if (local.value) {
    for (const key of ['daemons', 'global']) {
      if (key in local.value && !isObject(local.value[key])) report('warn', `"${key}" in ${localPath} is not a JSON object: it is IGNORED and the defaults apply`);
    }
    for (const [name, block] of Object.entries(isObject(local.value.daemons) ? local.value.daemons : {})) {
      if (!isObject(block)) report('warn', `"daemons.${name}" in ${localPath} is not a JSON object: it is IGNORED and the defaults for ${name} apply`);
    }
  }
  config = mergeConfig(base, local.value);
  return config;
}

// Saves run one at a time: each reads the local file, changes it and writes it
// back, so two that overlapped would each write a file without the other's change.
let saveChain = Promise.resolve();

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Change settings of one daemon: merge `patch` into `daemons.<name>` of the
 * LOCAL file (created when missing) and reload. The defaults file is never
 * written. A local file that exists but cannot be parsed is left alone and the
 * call throws, so a broken file is repaired by hand rather than overwritten.
 * Concurrent calls in this process are applied one after another, and the file
 * is replaced in one step (written beside itself, then renamed), so a reader
 * or a crash never sees half a file. `patch` must be a JSON object
 * and `name` a daemon the defaults or the local file has: anything else throws an
 * error with status 400. Returns the merged config.
 */
export async function saveDaemonConfig(name, patch, { defaultPath = DEFAULT_CONFIG_PATH, localPath = LOCAL_CONFIG_PATH } = {}) {
  if (!localPath) throw new Error('no local daemon config file in a test run (set UNDERTOW_DAEMON_CONFIG)');
  if (!isObject(patch)) throw badRequest('daemon settings must be a JSON object, e.g. {"enabled": true}');
  const run = saveChain.then(async () => {
    const local = await readConfigFile(localPath);
    if (local.error) throw new Error(`${localPath} is not valid JSON (${local.error}): fix or remove it, then retry`);
    const next = local.value || {};
    if (!isObject(next.daemons)) next.daemons = {};
    const shipped = (await readConfigFile(defaultPath)).value?.daemons;
    const known = [BUILT_IN_DEFAULTS.daemons, shipped, next.daemons].some(d => isObject(d) && Object.hasOwn(d, name));
    if (!known) throw badRequest(`unknown daemon: ${String(name).slice(0, 60)}`);
    next.daemons[name] = { ...(isObject(next.daemons[name]) ? next.daemons[name] : {}), ...patch };
    const tmp = `${localPath}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(next, null, 2) + '\n');
      await rename(tmp, localPath);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
    return loadConfig({ defaultPath, localPath });
  });
  saveChain = run.catch(() => {});
  return run;
}

export function getConfig() {
  return config || { daemons: {}, global: {} };
}

export function getDaemonConfig(name) {
  const c = getConfig();
  return c.daemons?.[name] || { enabled: false };
}

export function isDaemonEnabled(name) {
  return getDaemonConfig(name).enabled !== false;
}
