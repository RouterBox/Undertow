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
// UNDERTOW_DAEMON_CONFIG overrides the path of the local file.

import { readFile, writeFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_PATH = join(__dirname, '..', 'daemon-config.default.json');
// A test run must neither read nor write an install's local settings: unless
// the path is given explicitly, a test run has no local file. (Detected as in
// keeper.js: NODE_TEST_CONTEXT in a test child, --test in the runner itself.)
const IN_TEST_RUN = !!process.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test');
export const LOCAL_CONFIG_PATH = process.env.UNDERTOW_DAEMON_CONFIG || (IN_TEST_RUN ? null : join(__dirname, '..', 'daemon-config.json'));

const EMPTY = Object.freeze({ daemons: {}, global: {} });

let config = null;
const warned = new Set(); // one warning per problem, not one per load

function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[undertow] ${message}`);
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
 * Load and merge both files. A local file that cannot be parsed is not used
 * (the defaults apply) and is reported once on the console; it is never a
 * silent fall back to "every daemon unconfigured".
 */
export async function loadConfig({ defaultPath = DEFAULT_CONFIG_PATH, localPath = LOCAL_CONFIG_PATH } = {}) {
  const defaults = await readConfigFile(defaultPath);
  if (!defaults.found || defaults.error) {
    warnOnce(`default:${defaultPath}`, `daemon defaults not loaded from ${defaultPath} (${defaults.error || 'file missing'}): daemons run on their built-in defaults`);
  }
  const local = await readConfigFile(localPath);
  if (local.error) {
    warnOnce(`local:${localPath}`, `local daemon settings in ${localPath} are not valid JSON (${local.error}): they are IGNORED and the shipped defaults apply until the file is fixed`);
  }
  config = mergeConfig(defaults.value || EMPTY, local.value);
  return config;
}

/**
 * Change settings of one daemon: merge `patch` into `daemons.<name>` of the
 * LOCAL file (created when missing) and reload. The defaults file is never
 * written. A local file that exists but cannot be parsed is left alone and the
 * call throws, so a broken file is repaired by hand rather than overwritten.
 * Returns the merged config.
 */
export async function saveDaemonConfig(name, patch, { defaultPath = DEFAULT_CONFIG_PATH, localPath = LOCAL_CONFIG_PATH } = {}) {
  if (!localPath) throw new Error('no local daemon config file in a test run (set UNDERTOW_DAEMON_CONFIG)');
  if (!isObject(patch)) throw new Error('daemon settings must be a JSON object');
  const local = await readConfigFile(localPath);
  if (local.error) throw new Error(`${localPath} is not valid JSON (${local.error}): fix or remove it, then retry`);
  const next = local.value || {};
  if (!isObject(next.daemons)) next.daemons = {};
  next.daemons[name] = { ...(isObject(next.daemons[name]) ? next.daemons[name] : {}), ...patch };
  await writeFile(localPath, JSON.stringify(next, null, 2) + '\n');
  return loadConfig({ defaultPath, localPath });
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
