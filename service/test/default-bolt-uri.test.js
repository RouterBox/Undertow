// The Neo4j container's Bolt port is published on the IPv4 loopback address
// only. A default of "localhost" can resolve to the IPv6 loopback first, where
// nothing listens, so every default in the service names 127.0.0.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), '..');

test('every default Bolt address in the service is the IPv4 loopback', () => {
  const files = [...readdirSync(SERVICE).filter(f => f.endsWith('.js')), '.env.example'];
  const withDefault = [];
  for (const f of files) {
    const text = readFileSync(join(SERVICE, f), 'utf8');
    assert.doesNotMatch(text, /bolt:\/\/localhost/, f);
    if (/bolt:\/\/127\.0\.0\.1:7687/.test(text)) withDefault.push(f);
  }
  assert.deepEqual(withDefault.sort(), ['.env.example', 'backfill-embeddings.js', 'eval-recall.js', 'ingest-history.js', 'server.js', 'switch-embeddings.js']);
});
