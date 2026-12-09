// Model-provider status in the health endpoints: GET /health lists it under
// "degraded" and GET /undertow/health raises an alert, both from llmTrouble().
// A provider that rejects a model, or does not answer, must show; a service
// that has not called a model yet must not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { callLLM, getLLMStatus, llmTrouble, resetLLMStatus } from '../llm.js';

const failingWith = (status) => ({ createMessage: async () => { const e = new Error('nope'); e.status = status; throw e; } });
const working = { createMessage: async () => ({ content: [{ type: 'text', text: 'hi' }] }) };

test('untested and ok are no trouble', async () => {
  resetLLMStatus();
  assert.equal(getLLMStatus().state, 'untested');
  assert.equal(llmTrouble(), null);
  await callLLM('model-a', 's', 'u', 10, { provider: working });
  assert.equal(getLLMStatus().state, 'ok');
  assert.equal(llmTrouble(), null);
  resetLLMStatus();
});

test('a rejected model is reported by id, and clears when a call to it works', async () => {
  resetLLMStatus();
  await callLLM('model-a', 's', 'u', 10, { provider: failingWith(404) });
  assert.equal(getLLMStatus().state, 'failing');
  assert.match(llmTrouble(), /rejects calls to model-a/);
  await callLLM('model-a', 's', 'u', 10, { provider: working });
  assert.equal(llmTrouble(), null);
  resetLLMStatus();
});

test('a provider that answers with its own error is reported as giving no usable answer', async () => {
  resetLLMStatus();
  await callLLM('model-b', 's', 'u', 10, { provider: failingWith(503) });
  assert.equal(getLLMStatus().state, 'unreachable');
  assert.match(llmTrouble(), /no usable answer from the provider for model-b/);
  resetLLMStatus();
});

test('a rejected model and an unreachable one are both named', async () => {
  resetLLMStatus();
  await callLLM('model-a', 's', 'u', 10, { provider: failingWith(400) });
  await callLLM('model-b', 's', 'u', 10, { provider: failingWith(500) });
  const line = llmTrouble();
  assert.match(line, /rejects calls to model-a/);
  assert.match(line, /for model-b/);
  resetLLMStatus();
});

test('both health routes use it', () => {
  const server = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'server.js'), 'utf8');
  const health = server.slice(server.indexOf("app.get('/health'"), server.indexOf("app.post('/undertow/toggle'"));
  assert.match(health, /llmTrouble\(llm\)/);
  assert.match(health, /embeddings, llm \}/, 'the status object is in the reply');
  const graph = server.slice(server.indexOf("app.get('/undertow/health'"), server.indexOf("app.get('/undertow/logs'"));
  assert.match(graph, /LLM_DEGRADED: /);
});
