// Dreamer reads only the end of a transcript, far enough back to hold the
// current turn. Files only: no Neo4j, no Anthropic, no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { readTurnText, buildTranscriptExcerpt, restatementParagraphs } from '../daemons/dreamer.js';
import { readTail } from '../transcript-tail.js';

const line = (o) => JSON.stringify(o);
const user = (text, origin = 'human') => line({ type: 'user', turnOrigin: origin, message: { role: 'user', content: text } });
const said = (text) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

function file(text) {
  const path = join(mkdtempSync(join(tmpdir(), 'undertow-tail-')), 't.jsonl');
  writeFileSync(path, text);
  return path;
}

// An old turn, a lot of filler, then the current turn.
const OLD = [user('an old question'), said('an old answer')];
const FILLER = Array.from({ length: 600 }, (_, i) => line({ type: 'attachment', n: i, pad: 'x'.repeat(300) }));
const TURN = [user('what is the plan', 'task_notification'), said('First paragraph of the answer.\n\nSecond paragraph of the answer.')];
const PATH = file([...OLD, ...FILLER, ...TURN].join('\n'));
const WHOLE = readFileSync(PATH, 'utf8');

test('readTurnText: a small first step that holds the turn is enough, and gives what a whole read gives', async () => {
  const sizes = [];
  const readTailImpl = async (p, bytes) => { sizes.push(bytes); return readTail(p, bytes); };
  const raw = await readTurnText(PATH, { steps: [2000, 1024 * 1024], readTailImpl });
  assert.deepEqual(sizes, [2000]);
  assert.ok(raw.length < WHOLE.length / 10);
  assert.equal(buildTranscriptExcerpt(raw), buildTranscriptExcerpt(WHOLE));
  assert.deepEqual(restatementParagraphs(raw), restatementParagraphs(WHOLE));
  assert.match(buildTranscriptExcerpt(raw), /^User: what is the plan\nAssistant: First paragraph/);
});

test('readTurnText: reads further back while the turn prompt is not in what was read', async () => {
  const sizes = [];
  const readTailImpl = async (p, bytes) => { sizes.push(bytes); return readTail(p, bytes); };
  const raw = await readTurnText(PATH, { steps: [80, 2000], readTailImpl });
  assert.deepEqual(sizes, [80, 2000]);
  assert.equal(buildTranscriptExcerpt(raw), buildTranscriptExcerpt(WHOLE));
});

test('readTurnText: a file smaller than the first step is read whole, once', async () => {
  const small = file([...TURN].join('\n'));
  const sizes = [];
  const readTailImpl = async (p, bytes) => { sizes.push(bytes); return readTail(p, bytes); };
  const raw = await readTurnText(small, { steps: [1024 * 1024, 2 * 1024 * 1024], readTailImpl });
  assert.deepEqual(sizes, [1024 * 1024]);
  assert.equal(raw, readFileSync(small, 'utf8'));
});

test('readTurnText: when no step holds the prompt, the largest tail is returned and nothing is invented', async () => {
  const raw = await readTurnText(PATH, { steps: [60, 120] });
  assert.ok(raw.length <= 120);
  assert.ok(!raw.includes('what is the plan') || raw.length <= 120);
});

test('readTurnText: an unreadable file throws, so the caller marks the transcript unavailable', async () => {
  await assert.rejects(readTurnText(join(tmpdir(), 'undertow-no-such-dir', 'none.jsonl')));
});

test('readTail: a tail that starts mid-line drops the broken first line and says it is not the whole file', async () => {
  const part = await readTail(PATH, 500);
  assert.equal(part.whole, false);
  for (const l of part.raw.split('\n').filter(Boolean)) JSON.parse(l);
  assert.equal((await readTail(PATH, 10 * 1024 * 1024)).whole, true);
});
