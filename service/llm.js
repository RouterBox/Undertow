// LLM provider seam.
//
// Every model call in Undertow goes through this module: the service routes,
// the daemons (via the injected `callAnthropic`, which is `callLLM` below) and
// the historical ingestor. It owns two things:
//
//   1. Model resolution — which model id each role uses (env-overridable).
//   2. The provider — the thing that actually sends a request. The built-in
//      provider is Anthropic (@anthropic-ai/sdk). A deployment can supply its
//      own provider module without forking core (UNDERTOW_LLM_PROVIDER_MODULE).
//
// Env is read lazily (at call time), because ESM imports are evaluated before
// the importing module runs dotenv.config().
//
// Provider plugin contract
// ------------------------
// UNDERTOW_LLM_PROVIDER_MODULE points at an ESM module (absolute path, or
// relative to this service/ directory) that exports:
//
//   export async function createMessage({ model, system, userContent, maxTokens, thinking })
//
// and resolves to an Anthropic-Messages-shaped object:
//
//   { content: [{ type: 'text', text: '...' }], stop_reason?, usage? }
//
// `thinking` is undefined, { type: 'disabled' } or, for claude-sonnet-5-5,
// { type: 'between_tools' } (see thinkingOff); providers without a
// thinking concept can ignore it. To get the built-in retry/fallback, throw an
// error with `status = 429` (rate limited) or `status = 529` (overloaded).
// Any other error that carries an HTTP `status` ends the call: it returns
// null, no other model is tried, and the error is logged and recorded (see
// getLLMStatus). 400, 401, 403, 404 and 422 are read as a rejection of the
// request (unknown model id, a parameter the backend refuses, a bad key);
// other statuses as trouble on the backend's side.
// To have a failed turn summary retried later, throw an error with
// `connection = true` when the backend could not be reached (no HTTP reply:
// refused, reset, DNS, timeout); see isConnectionError.
// An optional `export const name = '...'` labels the provider in logs.

import Anthropic from '@anthropic-ai/sdk';
import { dirname, isAbsolute, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Defaults preserve the ids Undertow has always used.
export const DEFAULT_MODELS = Object.freeze({
  query: 'claude-haiku-5-5',      // flash selection, evaluations, session start, spider
  ingest: 'claude-haiku-5-5',     // Gobble / external / URL / file / historical ingest
  summarize: 'claude-sonnet-5-5', // Dreamer turn summaries, Wonder deep analysis
});

const ROLE_ENV = Object.freeze({
  query: 'UNDERTOW_QUERY_MODEL',
  ingest: 'UNDERTOW_INGEST_MODEL',
  summarize: 'UNDERTOW_SUMMARIZE_MODEL',
});

/** Resolve the model id for a role: 'query' | 'ingest' | 'summarize' | 'fallback'. */
export function resolveModel(role, env = process.env) {
  if (role === 'fallback') {
    // Historically the fallback is the query model (Haiku).
    return env.UNDERTOW_FALLBACK_MODEL || resolveModel('query', env);
  }
  if (!(role in DEFAULT_MODELS)) throw new Error(`unknown model role: ${role}`);
  return env[ROLE_ENV[role]] || DEFAULT_MODELS[role];
}

/**
 * A model id without its platform prefix, so the model family can be read
 * from it: 'anthropic.claude-sonnet-5-5', 'us.anthropic.claude-sonnet-5-5',
 * 'global.anthropic.claude-sonnet-5-5' and 'anthropic/claude-sonnet-5-5' all
 * give 'claude-sonnet-5-5'. An id with no 'claude-' in it is returned as it is.
 * Only for telling families apart: the request always carries the id as configured.
 */
export function baseModelId(model) {
  const id = String(model || '');
  const at = id.indexOf('claude-');
  return at > 0 ? id.slice(at) : id;
}

/**
 * The request value that turns thinking off. Sonnet 5.5 rejects
 * { type: 'disabled' } with a 400 and takes { type: 'between_tools' }.
 */
export function thinkingOff(model) {
  return baseModelId(model).startsWith('claude-sonnet-5-5') ? { type: 'between_tools' } : { type: 'disabled' };
}

/** Haiku 5.5, Sonnet 5 and Sonnet 5.5 think by default and burn small max_tokens budgets before writing any text. */
export function shouldDisableThinking(model) {
  const id = baseModelId(model);
  return id.startsWith('claude-haiku') || id.startsWith('claude-sonnet-5');
}

/** Built-in Anthropic provider. */
export function createAnthropicProvider(env = process.env) {
  const client = new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY,
    ...(env.UNDERTOW_LLM_BASE_URL ? { baseURL: env.UNDERTOW_LLM_BASE_URL } : {}),
    // Identity-linked ("All workspaces") API keys require the workspace to act in.
    defaultHeaders: env.ANTHROPIC_WORKSPACE_ID
      ? { 'anthropic-workspace-id': env.ANTHROPIC_WORKSPACE_ID }
      : undefined,
  });
  return {
    name: 'anthropic',
    createMessage({ model, system, userContent, maxTokens, thinking }) {
      return client.messages.create({
        model,
        max_tokens: maxTokens,
        ...(thinking ? { thinking } : {}),
        system,
        messages: [{ role: 'user', content: userContent }],
      });
    },
  };
}

/** Build the configured provider (does not cache). */
export async function loadProvider(env = process.env) {
  const modulePath = env.UNDERTOW_LLM_PROVIDER_MODULE;
  if (modulePath) {
    const abs = isAbsolute(modulePath) ? modulePath : resolve(__dirname, modulePath);
    const mod = await import(pathToFileURL(abs).href);
    const createMessage = mod.createMessage || mod.default?.createMessage;
    if (typeof createMessage !== 'function') {
      throw new Error(`UNDERTOW_LLM_PROVIDER_MODULE (${modulePath}) must export createMessage()`);
    }
    return { name: mod.name || mod.default?.name || `module:${modulePath}`, createMessage };
  }
  const provider = (env.UNDERTOW_LLM_PROVIDER || 'anthropic').toLowerCase();
  if (provider === 'anthropic') return createAnthropicProvider(env);
  throw new Error(`unknown UNDERTOW_LLM_PROVIDER "${provider}" — use "anthropic" or set UNDERTOW_LLM_PROVIDER_MODULE`);
}

/** True when the configured provider is the built-in Anthropic one (needs ANTHROPIC_API_KEY). */
export function usesAnthropicProvider(env = process.env) {
  return !env.UNDERTOW_LLM_PROVIDER_MODULE && (env.UNDERTOW_LLM_PROVIDER || 'anthropic').toLowerCase() === 'anthropic';
}

let providerPromise = null;
/** The process-wide provider, created on first use. */
export function getProvider() {
  if (!providerPromise) {
    providerPromise = loadProvider().catch(e => { providerPromise = null; throw e; });
  }
  return providerPromise;
}

/** Test hook: drop the cached provider. */
export function resetProvider() { providerPromise = null; }

/** Thrown by callLLM, only when asked to (throwOnConnectionError), when the provider could not be reached. */
export class LLMConnectionError extends Error {
  constructor(message) { super(message); this.name = 'LLMConnectionError'; }
}

/**
 * True when the provider never got an HTTP reply: the Anthropic SDK's
 * APIConnectionError ("Connection error.") and its timeout subclass ("Request
 * timed out."), or a custom provider's error marked `connection = true`.
 * An error with an HTTP status (400, 429, 529, ...) is never one.
 */
export function isConnectionError(e) {
  if (e?.status !== undefined) return false;
  return e instanceof Anthropic.APIConnectionError || e?.connection === true;
}

// --- Model call status ---
//
// A request the provider REJECTS (HTTP 400, 401, 403, 404 or 422: unknown
// model id, a parameter the backend refuses, a bad key) fails the same way on
// every call, and the callers only see null. So it is made loud here: one
// error line per model and status, repeated at most every REJECTION_LOG_MS
// with the number of failures in between, and a per-model record a health
// endpoint can show (getLLMStatus). Any other HTTP error (408, 500, 502, 503,
// 504, ...) is the provider's trouble, not the configuration's: it gets a
// shorter line under the same limit and is recorded as 'unreachable', as are a
// connection failure, a timeout and a model still busy (429/529) after every
// retry. Nothing of the request is logged, and anything in the provider's
// message that looks like a key or a token is removed.
const REJECTION_LOG_MS = 10 * 60_000;
const REJECTED_STATUSES = new Set([400, 401, 403, 404, 422]);
const modelStatus = new Map(); // model id -> see modelEntry

function modelEntry(model) {
  if (!modelStatus.has(model)) {
    modelStatus.set(model, { ok: 0, rejected: 0, unreachable: 0, lastOkAt: null, lastRejection: null, lastUnreachable: null, last: null, loggedAt: -Infinity, loggedStatus: null, unlogged: 0 });
  }
  return modelStatus.get(model);
}

/** A provider's message with anything that looks like a credential removed, cut to 200 characters. */
export function safeDetail(text) {
  return String(text || '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/((?:api[-_ ]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)(?!\[redacted\]|Bearer |Basic )[^\s"',;]{6,}/gi, '$1[redacted]')
    .replace(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{12,}/g, '[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .slice(0, 200);
}

// The provider could not serve the call for a reason that is not the request:
// reason 'connection' | 'timeout' | 'busy' | 'http' | 'error'.
function noteUnreachable(model, reason, now, extra = {}) {
  const m = modelEntry(model);
  m.unreachable++;
  m.lastUnreachable = { reason, ...extra, at: new Date(now()).toISOString() };
  m.last = 'unreachable';
}

// An HTTP error other than 429/529.
function noteHttpError(model, e, log, now) {
  const m = modelEntry(model);
  const t = now();
  const type = e?.error?.error?.type || e?.type || e?.name || 'error';
  const rejected = REJECTED_STATUSES.has(e.status);
  if (rejected) {
    m.rejected++;
    m.lastRejection = { status: e.status, type, at: new Date(t).toISOString() };
    m.last = 'rejected';
  } else {
    noteUnreachable(model, 'http', now, { status: e.status, type });
  }
  if (m.loggedStatus === e.status && t - m.loggedAt < REJECTION_LOG_MS) { m.unlogged++; return; }
  const earlier = m.unlogged ? ` (${m.unlogged} more since the last such line)` : '';
  m.loggedAt = t;
  m.loggedStatus = e.status;
  m.unlogged = 0;
  const message = rejected
    ? `MODEL CALL REJECTED: HTTP ${e.status} (${type}) for model "${model}"${earlier}. Every call with this model returns nothing until this is fixed, and no other model is tried. Check that the provider serves this model id and accepts its request parameters; the model ids are set by UNDERTOW_QUERY_MODEL, UNDERTOW_INGEST_MODEL and UNDERTOW_SUMMARIZE_MODEL`
    : `MODEL CALL FAILED: HTTP ${e.status} (${type}) for model "${model}"${earlier}. The provider reported an error of its own; this call returned nothing`;
  log('api', 'error', message, { detail: safeDetail(e?.message) });
}

/**
 * How the model calls are going, per model id, since the service started:
 *   { state: 'ok' | 'failing' | 'unreachable' | 'untested',
 *     failing: [model ids], unreachable: [model ids],
 *     models: { <id>: { ok, rejected, unreachable, lastOkAt,
 *                       lastRejection: { status, type, at } | null,
 *                       lastUnreachable: { reason, status?, type?, at } | null,
 *                       failing, state } } }
 * A model is failing when its most recent call was rejected by the provider
 * (HTTP 400, 401, 403, 404 or 422: it needs fixing). It is unreachable when
 * its most recent call got no usable answer for another reason: no connection,
 * a timeout, another HTTP error, or still busy (429/529) after every retry.
 * Overall: 'failing' if any model is, else 'unreachable' if any model is.
 * For a health endpoint.
 */
export function getLLMStatus() {
  const models = {};
  const failing = [];
  const unreachable = [];
  for (const [id, m] of modelStatus) {
    if (m.last === 'rejected') failing.push(id);
    if (m.last === 'unreachable') unreachable.push(id);
    models[id] = { ok: m.ok, rejected: m.rejected, unreachable: m.unreachable, lastOkAt: m.lastOkAt, lastRejection: m.lastRejection, lastUnreachable: m.lastUnreachable, failing: m.last === 'rejected', state: m.last === 'rejected' ? 'failing' : m.last };
  }
  const state = failing.length ? 'failing' : (unreachable.length ? 'unreachable' : (modelStatus.size ? 'ok' : 'untested'));
  return { state, failing, unreachable, models };
}

/** Test hook: forget the model call status. */
export function resetLLMStatus() { modelStatus.clear(); }

/**
 * Resilient call with retry + model fallback. Returns { response, model } or
 * null on failure (callers treat null as "no answer"). Callers read
 * response.content[0].text, so text blocks are moved to the front.
 *
 * A caller that must tell a connection failure from any other passes
 * throwOnConnectionError: the failure is logged as usual, then thrown as
 * LLMConnectionError instead of returned as null. Every other failure is null.
 *
 * Another model is tried only after 429/529 (the model is busy). A request
 * the provider answers with any other status is not retried on another model:
 * silently switching would hide a wrong model id or parameter. It is logged
 * loudly and recorded instead (noteHttpError, getLLMStatus).
 *
 * Signature matches the historical callAnthropic(model, system, userContent, maxTokens).
 */
export async function callLLM(model, system, userContent, maxTokens = 500, { log = () => {}, provider, throwOnConnectionError = false, now = Date.now } = {}) {
  const maxRetries = 2;
  const fallbackModel = resolveModel('fallback');
  let currentModel = model;
  let p = provider;
  if (!p) {
    try { p = await getProvider(); } catch (e) {
      log('api', 'error', `LLM provider unavailable: ${e.message}`);
      return null;
    }
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const message = await p.createMessage({
        model: currentModel,
        system,
        userContent,
        maxTokens,
        thinking: shouldDisableThinking(currentModel) ? thinkingOff(currentModel) : undefined,
      });
      const blocks = Array.isArray(message.content) ? message.content : [];
      if (!blocks.some(b => b?.type === 'text' && b.text)) {
        log('api', 'warn', `${currentModel} returned no text block`, {
          detail: `stop_reason=${message.stop_reason} types=${blocks.map(b => b?.type).join(',') || 'none'} out_tokens=${message.usage?.output_tokens}`
        });
      }
      message.content = [...blocks.filter(b => b?.type === 'text'), ...blocks.filter(b => b?.type !== 'text')];
      const ok = modelEntry(currentModel);
      ok.ok++;
      ok.lastOkAt = new Date(now()).toISOString();
      ok.last = 'ok';
      return { response: message, model: currentModel };
    } catch (e) {
      const isOverloaded = e.status === 529 || e.message?.includes('Overloaded') || e.message?.includes('overloaded');
      const isRateLimit = e.status === 429;

      if (isOverloaded || isRateLimit) {
        if (attempt < maxRetries) {
          // First retry: wait and try same model
          if (attempt === 0) {
            const delay = 2000 + Math.random() * 1000;
            log('api', 'warn', `${currentModel} ${e.status} — retrying in ${Math.round(delay)}ms`);
            await new Promise(r => setTimeout(r, delay));
          }
          // Second retry: fall back to cheaper model
          if (attempt === 1 && currentModel !== fallbackModel) {
            currentModel = fallbackModel;
            log('api', 'warn', `falling back to ${fallbackModel}`);
          }
        } else {
          log('api', 'error', `all retries exhausted for ${model} (${e.status})`);
          for (const busy of new Set([model, currentModel])) noteUnreachable(busy, 'busy', now, { status: e.status });
          return null;
        }
      } else if (e?.status !== undefined) {
        // An HTTP error that is not "busy": a rejection of the request, or the provider's own trouble.
        noteHttpError(currentModel, e, log, now);
        return null;
      } else {
        log('api', 'error', `${currentModel}: ${safeDetail(e.message)}`);
        noteUnreachable(currentModel, !isConnectionError(e) ? 'error' : (e instanceof Anthropic.APIConnectionTimeoutError ? 'timeout' : 'connection'), now);
        if (throwOnConnectionError && isConnectionError(e)) throw new LLMConnectionError(e.message);
        return null;
      }
    }
  }
  return null;
}
