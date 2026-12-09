// The age used for decay must be the total number of days since last_surfaced.
// duration.between(a, b).days is only the days component of a months-plus-days
// duration (40 days apart gives 9); duration.inDays(a, b).days is the total.
// The lexical search and the vault projection score neurons with the same
// formula as the retrieval daemons, so they need the same age.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { lexicalSearch } from '../daemons/lexical.js';

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), '..');

test('lexical search measures age in total days', async () => {
  const sent = [];
  await lexicalSearch({
    prompt: 'sourdough proofing temperature',
    ns: 'decay-days-test',
    runCypher: async (q) => {
      sent.push(q);
      return /AS daysSince/.test(q) ? [] : [{ name: 'A', flash: 'sourdough proofing temperature', body: '' }];
    },
  });
  const decay = sent.filter(q => /AS daysSince/.test(q));
  assert.equal(decay.length, 1, 'the decay query ran');
  assert.match(decay[0], /duration\.inDays\(n\.last_surfaced, datetime\(\)\)\.days AS daysSince/);
});

test('no service source takes the days component of a calendar duration', () => {
  const files = [
    ...readdirSync(SERVICE).filter(f => f.endsWith('.js')).map(f => join(SERVICE, f)),
    ...readdirSync(join(SERVICE, 'daemons')).filter(f => f.endsWith('.js')).map(f => join(SERVICE, 'daemons', f)),
  ];
  assert.ok(files.length > 20, 'the source files were found');
  for (const f of files) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /duration\.between\([^)]*\)\.days/, f);
  }
});
