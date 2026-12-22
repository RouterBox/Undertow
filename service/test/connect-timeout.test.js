import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'net';
import { applyConnectAttemptTimeout, CONNECT_ATTEMPT_TIMEOUT_MS } from '../connect-timeout.js';

test('applyConnectAttemptTimeout: raises the per-address attempt timeout above the 250 ms default', () => {
  const before = net.getDefaultAutoSelectFamilyAttemptTimeout();
  try {
    assert.equal(applyConnectAttemptTimeout(), CONNECT_ATTEMPT_TIMEOUT_MS);
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), CONNECT_ATTEMPT_TIMEOUT_MS);
    assert.ok(CONNECT_ATTEMPT_TIMEOUT_MS > 250);
  } finally {
    net.setDefaultAutoSelectFamilyAttemptTimeout(before);
  }
});
