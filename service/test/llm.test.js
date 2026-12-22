// Provider seam (llm.js): model resolution, plugin loading, call semantics.
// Hermetic — no network, no API key; providers are fakes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'url';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DEFAULT_MODELS, THINKING_ROOM, resolveModel, shouldDisableThinking,
  loadProvider, usesAnthropicProvider, callLLM,
} from '../llm.js';

// A minimal UNDERTOW_LLM_PROVIDER_MODULE plugin, written to a temp dir.
const FIXTURE = join(mkdtempSync(join(tmpdir(), 'undertow-llm-')), 'echo-provider.mjs');
writeFileSync(FIXTURE, `
export const name = 'echo';
export async function createMessage(req) {
  return { content: [{ type: 'text', text: 'echo:' + req.model + ':' + req.userContent }] };
}
`);

test('resolveModel: default model ids', () => {
  assert.equal(resolveModel('query', {}), 'claude-haiku-5-5');
  assert.equal(resolveModel('ingest', {}), 'claude-haiku-5-5');
  assert.equal(resolveModel('summarize', {}), 'claude-sonnet-5-6');
  assert.equal(resolveModel('fallback', {}), 'claude-haiku-5-5');
  assert.deepEqual({ ...DEFAULT_MODELS }, {
    query: 'claude-haiku-5-5', ingest: 'claude-haiku-5-5', summarize: 'claude-sonnet-5-6',
  });
});

test('resolveModel: per-role env overrides; fallback follows the query model', () => {
  const env = { UNDERTOW_QUERY_MODEL: 'q', UNDERTOW_INGEST_MODEL: 'i', UNDERTOW_SUMMARIZE_MODEL: 's' };
  assert.equal(resolveModel('query', env), 'q');
  assert.equal(resolveModel('ingest', env), 'i');
  assert.equal(resolveModel('summarize', env), 's');
  assert.equal(resolveModel('fallback', env), 'q');
  assert.equal(resolveModel('fallback', { ...env, UNDERTOW_FALLBACK_MODEL: 'f' }), 'f');
  assert.throws(() => resolveModel('nope', {}), /unknown model role/);
});

test('shouldDisableThinking: haiku, sonnet-5 and sonnet-5-5 only', () => {
  assert.equal(shouldDisableThinking('claude-haiku-5-5'), true);
  assert.equal(shouldDisableThinking('claude-sonnet-5'), true);
  assert.equal(shouldDisableThinking('claude-opus-5-5'), false);
  assert.equal(shouldDisableThinking('some-other-model'), false);
});

test('loadProvider: default is the built-in anthropic provider', async () => {
  assert.equal(usesAnthropicProvider({}), true);
  const p = await loadProvider({ ANTHROPIC_API_KEY: 'test' });
  assert.equal(p.name, 'anthropic');
  assert.equal(typeof p.createMessage, 'function');
});

test('loadProvider: unknown provider name is rejected', async () => {
  await assert.rejects(loadProvider({ UNDERTOW_LLM_PROVIDER: 'mystery' }), /unknown UNDERTOW_LLM_PROVIDER/);
});

test('loadProvider: UNDERTOW_LLM_PROVIDER_MODULE loads a plugin module', async () => {
  const env = { UNDERTOW_LLM_PROVIDER_MODULE: FIXTURE };
  assert.equal(usesAnthropicProvider(env), false);
  const p = await loadProvider(env);
  assert.equal(p.name, 'echo');
  const msg = await p.createMessage({ model: 'm', system: 's', userContent: 'hi', maxTokens: 10 });
  assert.equal(msg.content[0].text, 'echo:m:hi');
});

test('loadProvider: module without createMessage is rejected', async () => {
  const bad = fileURLToPath(new URL('../namespaces.js', import.meta.url));
  await assert.rejects(loadProvider({ UNDERTOW_LLM_PROVIDER_MODULE: bad }), /must export createMessage/);
});

test('callLLM: disables thinking for haiku, puts text blocks first', async () => {
  const seen = [];
  const provider = {
    async createMessage(req) {
      seen.push(req);
      return { content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'answer' }] };
    },
  };
  const out = await callLLM('claude-haiku-5-5', 'sys', 'user', 123, { provider });
  assert.equal(out.model, 'claude-haiku-5-5');
  assert.equal(out.response.content[0].text, 'answer');
  assert.deepEqual(seen[0], {
    model: 'claude-haiku-5-5', system: 'sys', userContent: 'user', maxTokens: 123,
    thinking: { type: 'disabled' },
  });
  await callLLM('claude-opus-5-5', 'sys', 'user', 50, { provider });
  assert.equal(seen[1].thinking, undefined);
  await callLLM('claude-sonnet-5-5', 'sys', 'user', 50, { provider });
  assert.deepEqual(seen[2].thinking, { type: 'between_tools' });
  assert.equal(seen[2].effort, undefined);
  // Sonnet 5.6 rejects both ways of turning thinking off: low effort and room for it instead.
  for (const id of ['claude-sonnet-5-6', 'global.anthropic.claude-sonnet-5-6']) {
    seen.length = 0;
    await callLLM(id, 'sys', 'user', 50, { provider });
    assert.deepEqual(seen[0], { model: id, system: 'sys', userContent: 'user', maxTokens: 50 + THINKING_ROOM, effort: 'low', thinking: undefined });
  }
});

test('callLLM: non-retryable error returns null', async () => {
  const provider = { async createMessage() { throw Object.assign(new Error('bad request'), { status: 400 }); } };
  assert.equal(await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider }), null);
});

test('callLLM: a request the provider rejects is loud, rate-limited, recorded, and never retried on another model', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  resetLLMStatus();
  assert.deepEqual(getLLMStatus(), { state: 'untested', failing: [], unreachable: [], models: {} });
  const asked = [];
  const notFound = Object.assign(new Error('model: gateway-sonnet does not exist'), { status: 404, error: { error: { type: 'not_found_error' } } });
  const provider = { async createMessage(req) { asked.push(req.model); throw notFound; } };
  const logs = [];
  const log = (endpoint, level, message, data) => logs.push({ endpoint, level, message, detail: data?.detail });
  let t = Date.parse('2030-01-01T00:00:00Z');
  const now = () => t;
  const call = () => callLLM('gateway-sonnet', 'SYSTEM PROMPT TEXT', 'USER TURN TEXT', 10, { provider, log, now });

  assert.equal(await call(), null);
  assert.deepEqual(asked, ['gateway-sonnet'], 'one attempt: no retry, no other model');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'error');
  assert.match(logs[0].message, /MODEL CALL REJECTED: HTTP 404 \(not_found_error\) for model "gateway-sonnet"/);
  assert.match(logs[0].message, /UNDERTOW_SUMMARIZE_MODEL/);
  assert.doesNotMatch(JSON.stringify(logs), /SYSTEM PROMPT TEXT|USER TURN TEXT/, 'nothing of the request is logged');

  // The same rejection again and again: counted, not logged, until the window has passed.
  for (let i = 0; i < 5; i++) { t += 1000; assert.equal(await call(), null); }
  assert.equal(logs.length, 1);
  t += 10 * 60_000;
  await call();
  assert.equal(logs.length, 2);
  assert.match(logs[1].message, /\(5 more since the last such line\)/);
  // Another rejection status is the same kind of line: counted within the window, logged after it.
  const badParam = { async createMessage() { throw Object.assign(new Error('thinking.type: unsupported'), { status: 400 }); } };
  t += 1000;
  await callLLM('gateway-sonnet', 's', 'u', 10, { provider: badParam, log, now });
  assert.equal(logs.length, 2);
  t += 10 * 60_000;
  await callLLM('gateway-sonnet', 's', 'u', 10, { provider: badParam, log, now });
  assert.equal(logs.length, 3);
  assert.match(logs[2].message, /HTTP 400/);
  assert.equal(logs[2].detail, 'thinking.type: unsupported');

  const failing = getLLMStatus();
  assert.equal(failing.state, 'failing');
  assert.deepEqual(failing.failing, ['gateway-sonnet']);
  assert.equal(failing.models['gateway-sonnet'].rejected, 9);
  assert.equal(failing.models['gateway-sonnet'].lastRejection.status, 400);

  // Another model working does not hide it; the model itself working again clears it.
  const good = { async createMessage() { return { content: [{ type: 'text', text: 'ok' }] }; } };
  t += 1000;
  await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider: good, log, now });
  assert.equal(getLLMStatus().state, 'failing');
  assert.equal(getLLMStatus().models['claude-haiku-5-5'].failing, false);
  t += 1000;
  await callLLM('gateway-sonnet', 's', 'u', 10, { provider: good, log, now });
  assert.deepEqual([getLLMStatus().state, getLLMStatus().failing], ['ok', []]);
  resetLLMStatus();
});

test('callLLM: only 400, 401, 402, 403 and 404 are called a rejection to fix; other HTTP errors get a shorter line and count as unreachable', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  const throwing = (status) => ({ async createMessage() { throw Object.assign(new Error(`upstream said ${status}`), { status }); } });
  let t = Date.parse('2030-01-01T00:00:00Z');
  const now = () => t;
  for (const status of [400, 401, 402, 403, 404, '404']) {
    resetLLMStatus();
    const logs = [];
    await callLLM('m-1', 's', 'u', 10, { provider: throwing(status), log: (e, level, message) => logs.push(message), now });
    assert.match(logs[0], new RegExp(`MODEL CALL REJECTED: HTTP ${status} `));
    assert.match(logs[0], /returns nothing until this is fixed/);
    assert.equal(getLLMStatus().state, 'failing', String(status));
  }
  for (const status of [408, 500, 502, 503, 504]) {
    resetLLMStatus();
    const logs = [];
    const log = (e, level, message) => logs.push({ level, message });
    for (let i = 0; i < 4; i++) { t += 1000; assert.equal(await callLLM('m-1', 's', 'u', 10, { provider: throwing(status), log, now }), null); }
    assert.equal(logs.length, 1, `${status}: the same limit of one line per window`);
    assert.equal(logs[0].level, 'error');
    assert.match(logs[0].message, new RegExp(`MODEL CALL FAILED: HTTP ${status} `));
    assert.doesNotMatch(logs[0].message, /until this is fixed|model id|UNDERTOW_/, `${status}: no advice to change the configuration`);
    assert.ok(logs[0].message.length < 160);
    const st = getLLMStatus();
    assert.deepEqual([st.state, st.failing, st.unreachable], ['unreachable', [], ['m-1']], String(status));
    assert.equal(st.models['m-1'].rejected, 0);
    assert.equal(st.models['m-1'].unreachable, 4);
    assert.deepEqual([st.models['m-1'].lastUnreachable.reason, st.models['m-1'].lastUnreachable.status], ['http', status]);
    t += 10 * 60_000;
    await callLLM('m-1', 's', 'u', 10, { provider: throwing(status), log, now });
    assert.match(logs[1].message, /\(3 more since the last such line\)/);
  }
  resetLLMStatus();
});

test('callLLM: a 413 or 422 rejects that one request: its own line, and the model is not marked failing or unreachable', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  const throwing = (status) => ({ async createMessage() { throw Object.assign(new Error(`upstream said ${status}`), { status }); } });
  const good = { async createMessage() { return { content: [{ type: 'text', text: 'ok' }] }; } };
  let t = Date.parse('2030-01-01T00:00:00Z');
  const now = () => t;
  for (const status of [413, 422, '422']) {
    resetLLMStatus();
    const logs = [];
    const log = (e, level, message) => logs.push({ level, message });
    await callLLM('m-1', 's', 'u', 10, { provider: good, log, now });
    for (let i = 0; i < 3; i++) { t += 1000; assert.equal(await callLLM('m-1', 's', 'u', 10, { provider: throwing(status), log, now }), null); }
    assert.equal(logs.length, 1, `${status}: one line per window`);
    assert.match(logs[0].message, new RegExp(`MODEL REQUEST REJECTED: HTTP ${status} `));
    assert.doesNotMatch(logs[0].message, /until this is fixed|model id|the key|UNDERTOW_/, `${status}: no advice to change the model or the key`);
    const st = getLLMStatus();
    assert.deepEqual([st.state, st.failing, st.unreachable], ['ok', [], []], String(status));
    assert.equal(st.models['m-1'].failing, false);
    assert.equal(st.models['m-1'].rejected, 0);
    assert.equal(st.models['m-1'].unreachable, 0);
  }
  resetLLMStatus();
});

test('getLLMStatus: a connection failure, a timeout and a model still busy after every retry show as unreachable; a good call clears it', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  resetLLMStatus();
  const throwing = (e) => ({ async createMessage() { throw e; } });
  const good = { async createMessage() { return { content: [{ type: 'text', text: 'ok' }] }; } };

  assert.equal(await callLLM('m-conn', 's', 'u', 10, { provider: throwing(Object.assign(new Error('socket hang up'), { connection: true })) }), null);
  assert.equal(await callLLM('m-timeout', 's', 'u', 10, { provider: throwing(new Anthropic.APIConnectionTimeoutError()) }), null);
  let st = getLLMStatus();
  assert.equal(st.state, 'unreachable');
  assert.deepEqual(st.unreachable, ['m-conn', 'm-timeout']);
  assert.equal(st.models['m-conn'].lastUnreachable.reason, 'connection');
  assert.equal(st.models['m-timeout'].lastUnreachable.reason, 'timeout');
  assert.equal(st.models['m-conn'].state, 'unreachable');
  assert.equal(st.models['m-conn'].failing, false);

  // Busy through every retry, the fallback model included: both are recorded.
  assert.equal(await callLLM('m-busy', 's', 'u', 10, { provider: throwing(Object.assign(new Error('rate limited'), { status: 429 })) }), null);
  st = getLLMStatus();
  assert.deepEqual(st.models['m-busy'].lastUnreachable.reason, 'busy');
  assert.equal(st.models['m-busy'].lastUnreachable.status, 429);
  assert.equal(st.models[resolveModel('fallback')].state, 'unreachable');

  // A rejection outranks it in the overall state; a good call on a model clears that model.
  await callLLM('m-bad', 's', 'u', 10, { provider: throwing(Object.assign(new Error('no such model'), { status: 404 })) });
  assert.equal(getLLMStatus().state, 'failing');
  for (const m of ['m-conn', 'm-timeout', 'm-busy', 'm-bad', resolveModel('fallback')]) await callLLM(m, 's', 'u', 10, { provider: good });
  st = getLLMStatus();
  assert.deepEqual([st.state, st.failing, st.unreachable], ['ok', [], []]);
  assert.equal(st.models['m-conn'].unreachable, 1, 'the count stays');
  resetLLMStatus();
});

test('the provider message in a log line is cut to 200 characters and carries no key or token', async () => {
  const { safeDetail, resetLLMStatus } = await import('../llm.js');
  resetLLMStatus();
  // Made-up values in the shapes credentials take (assembled here so that no scanner takes them for real ones).
  const secrets = [['sk', 'ant', 'api03', 'AbCdEfGhIjKlMnOpQrSt'].join('-'), 'abc.def-ghi_jklmnop', 'abcdef123456', ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxIn0', 'sig_nature-1'].join('.'), '0123456789abcdef'.repeat(2) + '0123'];
  const text = `invalid x-api-key: ${secrets[0]}; Authorization: Bearer ${secrets[1]} refused; api_key=${secrets[2]}; token ${secrets[3]}; key ${secrets[4]}`;
  const logs = [];
  const log = (endpoint, level, message, data) => logs.push({ message, detail: data?.detail });
  await callLLM('m-1', 's', 'u', 10, { provider: { async createMessage() { throw Object.assign(new Error(text), { status: 401 }); } }, log });
  await callLLM('m-2', 's', 'u', 10, { provider: { async createMessage() { throw Object.assign(new Error(text), { connection: true }); } }, log });
  assert.equal(logs.length, 2);
  for (const secret of secrets) assert.equal(JSON.stringify(logs).includes(secret), false, `not logged: ${secret.slice(0, 6)}...`);
  assert.match(logs[0].detail, /invalid x-api-key: \[redacted\]/);
  // What is not a credential is kept, and the length limit still holds.
  assert.equal(safeDetail('model: gateway-sonnet does not exist (request req_011CSHoEeqs5C35K2UUqR7Fy)'), 'model: gateway-sonnet does not exist (request req_011CSHoEeqs5C35K2UUqR7Fy)');
  assert.equal(safeDetail('thinking.type: unsupported'), 'thinking.type: unsupported');
  assert.equal(safeDetail('word '.repeat(100)).length, 200);
  resetLLMStatus();
});

test('model family helpers read a platform-prefixed model id', async () => {
  const { thinkingOff, baseModelId } = await import('../llm.js');
  for (const prefix of ['', 'anthropic.', 'us.anthropic.', 'global.anthropic.', 'anthropic/']) {
    assert.equal(baseModelId(`${prefix}claude-sonnet-5-5`), 'claude-sonnet-5-5', prefix);
    assert.equal(shouldDisableThinking(`${prefix}claude-sonnet-5-5`), true, prefix);
    assert.deepEqual(thinkingOff(`${prefix}claude-sonnet-5-5`), { type: 'between_tools' }, prefix);
    assert.equal(shouldDisableThinking(`${prefix}claude-sonnet-5`), true, prefix);
    assert.deepEqual(thinkingOff(`${prefix}claude-sonnet-5`), { type: 'disabled' }, prefix);
    assert.equal(shouldDisableThinking(`${prefix}claude-haiku-5-5`), true, prefix);
    assert.deepEqual(thinkingOff(`${prefix}claude-haiku-5-5`), { type: 'disabled' }, prefix);
    assert.equal(shouldDisableThinking(`${prefix}claude-opus-5-5`), false, prefix);
  }
  assert.equal(baseModelId('some-other-model'), 'some-other-model');
  assert.equal(baseModelId(undefined), '');
  // The request carries the id as configured, with the value its family takes.
  const sent = [];
  const provider = { async createMessage(req) { sent.push(req); return { content: [{ type: 'text', text: 'ok' }] }; } };
  await callLLM('us.anthropic.claude-sonnet-5-5', 's', 'u', 10, { provider });
  assert.equal(sent[0].model, 'us.anthropic.claude-sonnet-5-5');
  assert.deepEqual(sent[0].thinking, { type: 'between_tools' });
});

test('callLLM: a connection failure is null, or thrown as LLMConnectionError when the caller asks', async () => {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const { LLMConnectionError, isConnectionError } = await import('../llm.js');
  const failing = (e) => ({ async createMessage() { throw e; } });
  const sdkConnection = new Anthropic.APIConnectionError({});
  const sdkTimeout = new Anthropic.APIConnectionTimeoutError();
  const custom = Object.assign(new Error('socket hang up'), { connection: true });
  const badRequest = Object.assign(new Error('bad request'), { status: 400 });
  assert.equal(sdkConnection.message, 'Connection error.');
  assert.equal(sdkTimeout.message, 'Request timed out.');

  for (const e of [sdkConnection, sdkTimeout, custom]) {
    assert.equal(isConnectionError(e), true);
    // Default: null, as every caller but Dreamer's summarize expects.
    assert.equal(await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider: failing(e) }), null);
    await assert.rejects(
      callLLM('claude-haiku-5-5', 's', 'u', 10, { provider: failing(e), throwOnConnectionError: true }),
      err => err instanceof LLMConnectionError && err.message === e.message
    );
  }
  // An HTTP error is never a connection failure, whatever the caller asks.
  assert.equal(isConnectionError(badRequest), false);
  assert.equal(isConnectionError(Object.assign(new Error('Overloaded'), { status: 529 })), false);
  assert.equal(await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider: failing(badRequest), throwOnConnectionError: true }), null);
});

test('callLLM: a connection failure logs the underlying cause', async () => {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const { causeDetail } = await import('../llm.js');
  const socket = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  const dns = Object.assign(new Error('getaddrinfo failed'), { code: 'ENOTFOUND' });
  const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: socket });
  const e = new Anthropic.APIConnectionError({ cause: fetchFailed });

  assert.equal(causeDetail(e), 'fetch failed <- read ECONNRESET');
  assert.equal(causeDetail(new Anthropic.APIConnectionError({ cause: dns })), 'ENOTFOUND getaddrinfo failed');
  assert.equal(causeDetail(new Error('no cause')), '');

  const logged = [];
  const log = (...args) => logged.push(args);
  await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider: { async createMessage() { throw e; } }, log });
  assert.deepEqual(logged, [['api', 'error', 'claude-haiku-5-5: Connection error.', { detail: 'cause: fetch failed <- read ECONNRESET' }]]);

  logged.length = 0;
  await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider: { async createMessage() { throw new Error('boom'); } }, log });
  assert.deepEqual(logged, [['api', 'error', 'claude-haiku-5-5: boom', {}]]);
});

test('callLLM: overloaded twice falls back to the query model', async () => {
  const models = [];
  const provider = {
    async createMessage(req) {
      models.push(req.model);
      if (models.length < 3) throw Object.assign(new Error('Overloaded'), { status: 529 });
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
  const out = await callLLM('claude-sonnet-5', 's', 'u', 10, { provider });
  assert.deepEqual(models, ['claude-sonnet-5', 'claude-sonnet-5', resolveModel('fallback')]);
  assert.equal(out.model, resolveModel('fallback'));
});

test('thinkingOff: Sonnet 5.5 takes between_tools, other models take disabled', async () => {
  const { thinkingOff } = await import('../llm.js');
  assert.deepEqual(thinkingOff('claude-sonnet-5-5'), { type: 'between_tools' });
  assert.deepEqual(thinkingOff('claude-sonnet-5'), { type: 'disabled' });
  assert.deepEqual(thinkingOff('claude-haiku-5-5'), { type: 'disabled' });
});

test('callLLM: statuses that alternate share one log line per window', async () => {
  const { resetLLMStatus } = await import('../llm.js');
  resetLLMStatus();
  let t = Date.parse('2030-01-01T00:00:00Z');
  let n = 0;
  const provider = { async createMessage() { throw Object.assign(new Error('bad gateway'), { status: n++ % 2 ? 503 : 502 }); } };
  const logs = [];
  for (let i = 0; i < 20; i++) { t += 1000; await callLLM('m-1', 's', 'u', 10, { provider, log: (e, level, message) => logs.push(message), now: () => t }); }
  assert.equal(logs.length, 1);
  // A rejection is another kind of line and is still said at once.
  await callLLM('m-1', 's', 'u', 10, { provider: { async createMessage() { throw Object.assign(new Error('bad key'), { status: 401 }); } }, log: (e, level, message) => logs.push(message), now: () => t });
  assert.equal(logs.length, 2);
  assert.match(logs[1], /MODEL CALL REJECTED: HTTP 401/);
  resetLLMStatus();
});

test('getLLMStatus: a rejected model stays failing through later outages, until a call to it works', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  resetLLMStatus();
  const throwing = (e) => ({ async createMessage() { throw e; } });
  await callLLM('m-1', 's', 'u', 10, { provider: throwing(Object.assign(new Error('bad key'), { status: 401 })) });
  for (const later of [Object.assign(new Error('unavailable'), { status: 503 }), Object.assign(new Error('socket hang up'), { connection: true })]) {
    await callLLM('m-1', 's', 'u', 10, { provider: throwing(later) });
    const st = getLLMStatus();
    assert.deepEqual([st.state, st.failing, st.models['m-1'].state, st.models['m-1'].failing], ['failing', ['m-1'], 'failing', true]);
    assert.equal(st.models['m-1'].lastRejection.status, 401);
  }
  await callLLM('m-1', 's', 'u', 10, { provider: { async createMessage() { return { content: [{ type: 'text', text: 'ok' }] }; } } });
  assert.deepEqual([getLLMStatus().state, getLLMStatus().models['m-1'].failing], ['ok', false]);
  resetLLMStatus();
});

test('callLLM: a provider that throws null, a string, or an error with no usable message or a status as text is handled, not a crash', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  resetLLMStatus();
  for (const thrown of [null, undefined, 'plain text', 42, { message: { nested: true } }, { message: null }, Object.assign(new Error('x'), { message: 7 })]) {
    const logs = [];
    assert.equal(await callLLM('m-1', 's', 'u', 10, { provider: { async createMessage() { throw thrown; } }, log: (e, level, message) => logs.push(message), throwOnConnectionError: true }), null, String(thrown));
    assert.equal(logs.length, 1);
  }
  assert.equal(getLLMStatus().models['m-1'].lastUnreachable.reason, 'error');
  // A status that arrives as text is read as the number it is.
  resetLLMStatus();
  await callLLM('m-2', 's', 'u', 10, { provider: { async createMessage() { throw { status: '401', message: 'bad key' }; } } });
  assert.deepEqual([getLLMStatus().state, getLLMStatus().models['m-2'].lastRejection.status], ['failing', 401]);
  resetLLMStatus();
});

test('safeDetail: query values, credentials in a URL, two-part JWTs and short prefixed tokens are removed', async () => {
  const { safeDetail } = await import('../llm.js');
  const jwt2 = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxIn0'].join('.');
  const cases = [
    ['GET https://gw.example/v1?key=abc&x=1 failed', 'abc', 'GET https://gw.example/v1?key=[redacted]&x=1 failed'],
    ['https://gw.example/v1?a=1&api_key=zz9 bad', 'zz9', 'https://gw.example/v1?a=1&api_key=[redacted] bad'],
    ['https://svc:' + 'hunter2@gw.example/v1 refused', 'hunter2', 'https://[redacted]@gw.example/v1 refused'],
    [`token ${jwt2} expired`, jwt2, 'token [redacted] expired'],
    ['gh' + 'p_AbCd1234 was sent', 'AbCd1234', '[redacted] was sent'],
    ['AK' + 'IAABCD1234 was sent', 'ABCD1234', '[redacted] was sent'],
  ];
  for (const [text, secret, expected] of cases) {
    assert.equal(safeDetail(text), expected);
    assert.equal(safeDetail(text).includes(secret), false);
  }
  assert.equal(safeDetail('see https://docs.example/errors?page=2 at 10:30:15'), 'see https://docs.example/errors?page=2 at 10:30:15');
  assert.equal(safeDetail(null), '');
});

test('safeDetail: a base64 value with / or + in it is removed whole, tail and padding included', async () => {
  const { safeDetail } = await import('../llm.js');
  // Made-up values. In the first no stretch between the separators is 32 long;
  // the second has a long stretch first and a short tail after a '/'.
  const broken = ['aB3', 'dE5', 'gH7', 'jK9', 'mN1', 'pQ3', 'sT5', 'vW7', 'yZ9', 'bC1', 'eF3'].join('/').replace(/\/(?=dE5|jK9|pQ3|vW7|bC1)/g, '+') + '==';
  const tailed = 'Qw7' + 'xY2zAb4'.repeat(5) + '/Rt6+Lm9Zk0=';
  for (const secret of [broken, tailed]) {
    const out = safeDetail(`signature ${secret} did not verify`);
    assert.equal(out, 'signature [redacted] did not verify');
  }
  assert.equal(safeDetail(`sig:${tailed}`).includes('Lm9Zk0'), false, 'no tail left behind');
  // Not base64: a long lower-case URL path, and a short request id, are kept.
  assert.equal(safeDetail('POST /v1/organizations/workspaces/models/list returned 404'), 'POST /v1/organizations/workspaces/models/list returned 404');
  assert.equal(safeDetail('request req_011CSHoEeqs5C35K2UUqR7Fy'), 'request req_011CSHoEeqs5C35K2UUqR7Fy');
});
