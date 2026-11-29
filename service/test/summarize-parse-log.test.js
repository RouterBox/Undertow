// Dreamer's reply log: when the reply's JSON does not parse, the log line says
// which error and where, and never carries reply text. A JSON.parse message can
// quote the text it was parsing, so the message itself is not logged.
// Uses stubbed runCypher / callAnthropic, so no Neo4j or network is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleSummarize, parseErrorShape } from '../daemons/dreamer.js';

// Assembled at run time; stands for something in a reply that must stay out of the log.
const MARKER = ['ZEBRA', 'QUAGGA', '7'].join('');

function harness(text) {
  const logs = [];
  const queries = [];
  const entry = {
    turn: Date.now(), flashes: ['kettle flash'], sourceNeurons: ['Kettle'],
    neuronDomains: { Kettle: true }, neuronDaemons: { Kettle: 'vector' }
  };
  const session = { activeTopics: [], pendingFlashes: [entry] };
  const deps = {
    req_body: { session_id: 's1' },
    session,
    runCypher: async (query) => { queries.push(query); return []; },
    callAnthropic: async () => ({ model: 'claude-sonnet-5-5', response: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } }),
    embedNeuron: async () => { queries.push('embed'); }, randomUUID: () => 'u',
    isDaemonEnabled: () => false, getDaemonConfig: () => ({}),
    wonder: {}, spider: {}, janitor: {}, prowler: {},
    log: (endpoint, level, message, extra) => logs.push({ endpoint, level, message, detail: extra?.detail })
  };
  return { deps, entry, session, logs, queries };
}

// Malformed in ways that make the engine quote its input: once whole (a short
// reply), once as an excerpt around the bad token (a long one).
const REPLIES = {
  short: `{"a": ${MARKER}}`,
  long: `{"insights": [], "train_of_thought": ["kettle", "teapot"], "note": ${MARKER} and then some more words to make it long}`
};

for (const [size, text] of Object.entries(REPLIES)) {
  test(`a ${size} reply that does not parse is logged by error name and position, without reply text`, async () => {
    let quoted;
    try { JSON.parse(text); } catch (e) { quoted = e.message; }
    assert.ok(quoted, 'the reply is not valid JSON');

    const h = harness(text);
    await handleSummarize(h.deps);

    const lines = h.logs.filter(l => l.endpoint === 'summarize' && /JSON parse failed/.test(l.message));
    assert.equal(lines.length, 1);
    const { level, message, detail } = lines[0];
    assert.equal(level, 'warn');
    assert.equal(message, 'reply (human turn): JSON parse failed');
    // The whole detail: the shape description, then the error name and position.
    const shape = `blocks [text], first block text ${text.length} chars, stop_reason end_turn; `;
    assert.ok(detail.startsWith(shape), detail);
    const tail = detail.slice(shape.length);
    assert.match(tail, /^SyntaxError at position (\d+|unknown)$/);

    for (const logged of h.logs.map(l => `${l.message} ${l.detail ?? ''}`)) {
      assert.ok(!logged.includes(MARKER), `the marker is in the log: ${logged}`);
    }
    for (let i = 0; i + 6 <= text.length; i++) {
      const run = text.slice(i, i + 6);
      assert.ok(!`${message} ${tail}`.includes(run), `reply text in the log line: ${run}`);
    }

    // The turn is dropped as before: nothing written, nothing judged, the claim released.
    assert.deepEqual(h.queries.filter(q => /\b(CREATE|MERGE|SET|DELETE)\b/.test(q)), []);
    assert.ok(!h.queries.includes('embed'));
    assert.notEqual(h.entry.judged, true);
    assert.ok(!h.entry.judging);
    assert.deepEqual(h.session.activeTopics, []);
  });
}

test('parseErrorShape keeps the name and the position the engine reports, and nothing else', () => {
  const err = (message, name = 'SyntaxError') => Object.assign(new Error(message), { name });
  assert.equal(parseErrorShape(err('Unexpected token x in JSON at position 123')), 'SyntaxError at position 123');
  assert.equal(parseErrorShape(err("Expected ':' after property name in JSON at position 5 (line 1 column 6)")), 'SyntaxError at position 5');
  assert.equal(parseErrorShape(err(`Unexpected token 'Z', "{"a": ${MARKER}}" is not valid JSON`)), 'SyntaxError at position unknown');
  // A position that is only inside the quoted input is reply text, not the engine's.
  assert.equal(parseErrorShape(err(`Unexpected token 'a', "{at position 77 ${MARKER}}" is not valid JSON`)), 'SyntaxError at position unknown');
  assert.equal(parseErrorShape(err('anything', `${MARKER} name with spaces`)), 'Error at position unknown');
  assert.equal(parseErrorShape(undefined), 'Error at position unknown');
});
