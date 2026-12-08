// Provider seam (llm.js): model resolution, plugin loading, call semantics.
// Hermetic — no network, no API key; providers are fakes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'url';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DEFAULT_MODELS, resolveModel, shouldDisableThinking,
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
  assert.equal(resolveModel('summarize', {}), 'claude-sonnet-5-5');
  assert.equal(resolveModel('fallback', {}), 'claude-haiku-5-5');
  assert.deepEqual({ ...DEFAULT_MODELS }, {
    query: 'claude-haiku-5-5', ingest: 'claude-haiku-5-5', summarize: 'claude-sonnet-5-5',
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
});

test('callLLM: non-retryable error returns null', async () => {
  const provider = { async createMessage() { throw Object.assign(new Error('bad request'), { status: 400 }); } };
  assert.equal(await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider }), null);
});

test('callLLM: a request the provider rejects is loud, rate-limited, recorded, and never retried on another model', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  resetLLMStatus();
  assert.deepEqual(getLLMStatus(), { state: 'untested', failing: [], models: {} });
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
  assert.match(logs[1].message, /\(5 more rejection\(s\) since the last such line\)/);
  // A different status is news and is logged at once.
  t += 1000;
  await callLLM('gateway-sonnet', 's', 'u', 10, { provider: { async createMessage() { throw Object.assign(new Error('thinking.type: unsupported'), { status: 400 }); } }, log, now });
  assert.equal(logs.length, 3);
  assert.match(logs[2].message, /HTTP 400/);
  assert.equal(logs[2].detail, 'thinking.type: unsupported');

  const failing = getLLMStatus();
  assert.equal(failing.state, 'failing');
  assert.deepEqual(failing.failing, ['gateway-sonnet']);
  assert.equal(failing.models['gateway-sonnet'].rejected, 8);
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

test('callLLM: a busy model (429/529) and a connection failure are not recorded as rejections', async () => {
  const { getLLMStatus, resetLLMStatus } = await import('../llm.js');
  resetLLMStatus();
  const conn = { async createMessage() { throw Object.assign(new Error('socket hang up'), { connection: true }); } };
  assert.equal(await callLLM('claude-haiku-5-5', 's', 'u', 10, { provider: conn }), null);
  assert.equal(getLLMStatus().state, 'untested');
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
