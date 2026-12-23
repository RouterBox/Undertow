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
//   export async function createMessage({ model, system, userContent, maxTokens, thinking, effort })
//
// and resolves to an Anthropic-Messages-shaped object:
//
//   { content: [{ type: 'text', text: '...' }], stop_reason?, usage? }
//
// `thinking` is undefined, { type: 'disabled' } or, for claude-sonnet-5-5,
// { type: 'between_tools' } (see thinkingOff). `effort` is 'low' for a model whose
// thinking cannot be turned off (see alwaysThinks), else undefined. Providers
// without a thinking concept can ignore both. To get the built-in retry/fallback, throw an
// error with `status = 429` (rate limited) or `status = 529` (overloaded).
// Any other error that carries an HTTP `status` ends the call: it returns
// null, no other model is tried, and the error is logged and recorded (see
// getLLMStatus). 400, 401, 402, 403 and 404 are read as a problem with the
// model or the key (unknown model id, a parameter the backend refuses, a bad
// key); 413 and 422 as a rejection of that one request; other statuses as
// trouble on the backend's side.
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
  summarize: 'claude-sonnet-5-6', // Dreamer turn summaries, Wonder deep analysis
});

const ROLE_ENV = Object.freeze({
  query: 'UNDERTOW_QUERY_MODEL',
  ingest: 'UNDERTOW_INGEST_MODEL',
  summarize: 'UNDERTOW_SUMMARIZE_MODEL',
});

/** Resolve the model id for a role: 'query' | 'pick' | 'ingest' | 'summarize' | 'fallback'. */
export function resolveModel(role, env = process.env) {
  if (role === 'fallback') {
    // Historically the fallback is the query model (Haiku).
    return env.UNDERTOW_FALLBACK_MODEL || resolveModel('query', env);
  }
  // Curated mode's choice of which memories to show: the query model unless set.
  if (role === 'pick') return env.UNDERTOW_PICK_MODEL || resolveModel('query', env);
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

/**
 * Sonnet 5.6 answers a request that turns thinking off with a 400. It gets low
 * effort instead, and THINKING_ROOM on top of the caller's max_tokens, because
 * thinking counts toward that limit and would otherwise eat the reply.
 */
export function alwaysThinks(model) {
  return baseModelId(model).startsWith('claude-sonnet-5-6');
}
export const THINKING_ROOM = 4096;

/** Haiku 5.5, Sonnet 5 and Sonnet 5.5 think by default and burn small max_tokens budgets before writing any text. */
export function shouldDisableThinking(model) {
  if (alwaysThinks(model)) return false;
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
    createMessage({ model, system, userContent, maxTokens, thinking, effort }) {
      return client.messages.create({
        model,
        max_tokens: maxTokens,
        ...(thinking ? { thinking } : {}),
        ...(effort ? { output_config: { effort } } : {}),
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
// A request the provider REJECTS (HTTP 400, 401, 402, 403 or 404: unknown
// model id, a parameter the backend refuses, a bad key) fails the same way on
// every call, and the callers only see null. So it is made loud here: one
// error line per model, repeated at most every REJECTION_LOG_MS with the
// number of failures in between (whatever their status), and a per-model record a health
// endpoint can show (getLLMStatus). Any other HTTP error (408, 500, 502, 503,
// 504, ...) is the provider's trouble, not the configuration's: it gets a
// shorter line under the same limit and is recorded as 'unreachable', as are a
// connection failure, a timeout and a model still busy (429/529) after every
// retry. Nothing of the request is logged, and anything in the provider's
// message that looks like a key or a token is removed.
// HTTP 413 (too large) and 422 (content the provider cannot process) are
// different: they reject this one request, not the model or the key, and the
// next call may well work. They get a line of their own under the same limit
// and leave the model's state as it was: not failing, not unreachable.
const REJECTION_LOG_MS = 10 * 60_000;
const REJECTED_STATUSES = new Set([400, 401, 402, 403, 404]);
const REQUEST_REJECTED_STATUSES = new Set([413, 422]);
const modelStatus = new Map(); // model id -> see modelEntry

function modelEntry(model) {
  if (!modelStatus.has(model)) {
    modelStatus.set(model, { ok: 0, rejected: 0, unreachable: 0, lastOkAt: null, lastRejection: null, lastUnreachable: null, last: null, needsFix: false, logged: {} });
  }
  return modelStatus.get(model);
}

/** A provider's message with anything that looks like a credential removed, cut to 200 characters. */
export function safeDetail(text) {
  return String(text ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    // user:password@ in a URL
    .replace(/(:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[redacted]@')
    // JWTs, with or without a signature part
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g, '[redacted]')
    // ?key=..., &api_key=..., &token=... in a URL, whatever the length
    .replace(/([?&](?:[a-z_-]*key|[a-z_-]*token|[a-z_-]*secret|password|sig|signature)=)[^&\s"'#]+/gi, '$1[redacted]')
    .replace(/((?:api[-_ ]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)(?!\[redacted\]|Bearer |Basic )[^\s"',;&]{6,}/gi, '$1[redacted]')
    // tokens known by their prefix, however short
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA)[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{12,}/g, '[redacted]')
    // Standard base64 has '/' and '+' in it and may end in '='. The rule below
    // stops at those, so it kept the tail of such a token, or all of it when no
    // stretch between them was 32 long. A long run that has them is removed
    // whole when it mixes upper case, lower case and digits, as base64 does; a
    // lower-case URL path of the same length is not that and is kept.
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, (t) => (/[+/]/.test(t) && /[A-Z]/.test(t) && /[a-z]/.test(t) && /\d/.test(t) ? '[redacted]' : t))
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .slice(0, 200);
}

// What a provider threw, made safe to read: an object (a provider may throw
// null or a string), a numeric status even when it arrived as "503", and a
// message that is a string.
function readThrown(thrown) {
  const e = thrown && typeof thrown === 'object' ? thrown : new Error(thrown == null ? 'the provider threw no error object' : String(thrown));
  const status = typeof e.status === 'string' && /^\s*\d{3}\s*$/.test(e.status) ? Number(e.status) : e.status;
  const message = typeof e.message === 'string' ? e.message : (e.message == null ? '' : String(e.message));
  return { e, status, message };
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
function noteHttpError(model, e, status, message, log, now) {
  const m = modelEntry(model);
  const t = now();
  const type = e?.error?.error?.type || e?.type || e?.name || 'error';
  const rejected = REJECTED_STATUSES.has(status);
  const requestRejected = REQUEST_REJECTED_STATUSES.has(status);
  if (rejected) {
    m.rejected++;
    m.lastRejection = { status, type, at: new Date(t).toISOString() };
    m.last = 'rejected';
    m.needsFix = true; // until a call to this model works
  } else if (!requestRejected) {
    noteUnreachable(model, 'http', now, { status, type });
  }
  // One line per kind of line per window: statuses that alternate do not get one each.
  const kind = rejected ? 'rejected' : (requestRejected ? 'request' : 'failed');
  const logged = m.logged[kind] || (m.logged[kind] = { at: -Infinity, unlogged: 0 });
  if (t - logged.at < REJECTION_LOG_MS) { logged.unlogged++; return; }
  const earlier = logged.unlogged ? ` (${logged.unlogged} more since the last such line)` : '';
  logged.at = t;
  logged.unlogged = 0;
  const line = rejected
    ? `MODEL CALL REJECTED: HTTP ${status} (${type}) for model "${model}"${earlier}. Every call with this model returns nothing until this is fixed, and no other model is tried. Check that the provider serves this model id and accepts its request parameters; the model ids are set by UNDERTOW_QUERY_MODEL, UNDERTOW_INGEST_MODEL and UNDERTOW_SUMMARIZE_MODEL`
    : requestRejected
      ? `MODEL REQUEST REJECTED: HTTP ${status} (${type}) for model "${model}"${earlier}. The provider refused this request (too large, or content it cannot process); this call returned nothing, other calls are not affected`
      : `MODEL CALL FAILED: HTTP ${status} (${type}) for model "${model}"${earlier}. The provider reported an error of its own; this call returned nothing`;
  log('api', 'error', line, { detail: safeDetail(message) });
}

/**
 * How the model calls are going, per model id, since the service started:
 *   { state: 'ok' | 'failing' | 'unreachable' | 'untested',
 *     failing: [model ids], unreachable: [model ids],
 *     models: { <id>: { ok, rejected, unreachable, lastOkAt,
 *                       lastRejection: { status, type, at } | null,
 *                       lastUnreachable: { reason, status?, type?, at } | null,
 *                       failing, state } } }
 * A model is failing from the moment the provider rejects a call to it (HTTP
 * 400, 401, 402, 403 or 404: it needs fixing) until a call to it
 * works; an outage in between does not hide that. Otherwise it is unreachable
 * when its most recent call got no usable answer: no connection, a timeout,
 * another HTTP error, or still busy (429/529) after every retry. A 413 or 422
 * rejects one request only and changes neither.
 * Overall: 'failing' if any model is, else 'unreachable' if any model is.
 * For a health endpoint.
 */
export function getLLMStatus() {
  const models = {};
  const failing = [];
  const unreachable = [];
  for (const [id, m] of modelStatus) {
    const state = m.needsFix ? 'failing' : m.last;
    if (state === 'failing') failing.push(id);
    if (state === 'unreachable') unreachable.push(id);
    models[id] = { ok: m.ok, rejected: m.rejected, unreachable: m.unreachable, lastOkAt: m.lastOkAt, lastRejection: m.lastRejection, lastUnreachable: m.lastUnreachable, failing: m.needsFix, state };
  }
  const state = failing.length ? 'failing' : (unreachable.length ? 'unreachable' : (modelStatus.size ? 'ok' : 'untested'));
  return { state, failing, unreachable, models };
}

/**
 * What a health endpoint should say about a getLLMStatus() result: one line
 * when a model is failing or unreachable, null when every model called so far
 * works ('ok') or none has been called yet ('untested').
 */
export function llmTrouble(status = getLLMStatus()) {
  const parts = [];
  if (status?.failing?.length) parts.push(`the provider rejects calls to ${status.failing.join(', ')} (check the model id and the key)`);
  if (status?.unreachable?.length) parts.push(`no usable answer from the provider for ${status.unreachable.join(', ')}`);
  return parts.length ? parts.join('; ') : null;
}

/** Test hook: forget the model call status. */
export function resetLLMStatus() { modelStatus.clear(); }

/**
 * The chain of underlying errors behind e (at most three deep), as one line:
 * "fetch failed <- ECONNRESET read ECONNRESET". The SDK's "Connection error."
 * says nothing about why; the code on the cause (ECONNRESET, ETIMEDOUT,
 * ENOTFOUND, ...) does. Empty when e has no cause.
 */
export function causeDetail(e) {
  const parts = [];
  for (let c = e?.cause, depth = 0; c && depth < 3; c = c.cause, depth++) {
    const message = String(c.message ?? c);
    const code = c.code && !message.includes(c.code) ? `${c.code} ` : '';
    parts.push(code + message);
  }
  return parts.join(' <- ').slice(0, 300);
}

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
      log('api', 'error', `LLM provider unavailable: ${safeDetail(e?.message)}`);
      return null;
    }
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const message = await p.createMessage({
        model: currentModel,
        system,
        userContent,
        maxTokens: alwaysThinks(currentModel) ? maxTokens + THINKING_ROOM : maxTokens,
        ...(alwaysThinks(currentModel) ? { effort: 'low' } : {}),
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
      ok.needsFix = false;
      return { response: message, model: currentModel };
    } catch (thrown) {
      const { e, status, message } = readThrown(thrown);
      const isOverloaded = status === 529 || message.includes('Overloaded') || message.includes('overloaded');
      const isRateLimit = status === 429;

      if (isOverloaded || isRateLimit) {
        if (attempt < maxRetries) {
          // First retry: wait and try same model
          if (attempt === 0) {
            const delay = 2000 + Math.random() * 1000;
            log('api', 'warn', `${currentModel} ${status} — retrying in ${Math.round(delay)}ms`);
            await new Promise(r => setTimeout(r, delay));
          }
          // Second retry: fall back to cheaper model
          if (attempt === 1 && currentModel !== fallbackModel) {
            currentModel = fallbackModel;
            log('api', 'warn', `falling back to ${fallbackModel}`);
          }
        } else {
          log('api', 'error', `all retries exhausted for ${model} (${status})`);
          for (const busy of new Set([model, currentModel])) noteUnreachable(busy, 'busy', now, { status });
          return null;
        }
      } else if (status !== undefined) {
        // An HTTP error that is not "busy": a rejection of the request, or the provider's own trouble.
        noteHttpError(currentModel, e, status, message, log, now);
        return null;
      } else {
        const cause = causeDetail(e);
        log('api', 'error', `${currentModel}: ${safeDetail(message)}`, cause ? { detail: `cause: ${safeDetail(cause)}` } : {});
        noteUnreachable(currentModel, !isConnectionError(e) ? 'error' : (e instanceof Anthropic.APIConnectionTimeoutError ? 'timeout' : 'connection'), now);
        if (throwOnConnectionError && isConnectionError(e)) throw new LLMConnectionError(message);
        return null;
      }
    }
  }
  return null;
}
