// The project tag ingest-history.js puts on the neurons it creates.
// Pure: no Neo4j, no .env, no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { historyProject } from '../history-project.js';
import { mapCwdToProject } from '../daemons/impulse.js';

const entry = (o) => JSON.stringify(o);

test('historyProject: a transcript cwd maps exactly as a live hook cwd does', () => {
  for (const cwd of ['/srv/work/acme-api', 'C:/work/acme-api', 'C:\\work\\Acme.Api', 'acme-api']) {
    const lines = [entry({ type: 'user', cwd, message: { role: 'user', content: 'hello' } })];
    assert.equal(historyProject(lines), mapCwdToProject(cwd));
  }
  assert.equal(historyProject([entry({ cwd: 'C:\\work\\Acme.Api' })]), 'c:\\work\\acme.api');
});

test('historyProject: skips entries with no cwd and takes the first one that has it', () => {
  const lines = [
    entry({ type: 'summary', sessionId: 's1' }),
    'not json',
    entry({ type: 'attachment', cwd: '' }),
    entry({ type: 'attachment', cwd: 42 }),
    entry({ type: 'user', cwd: '/srv/work/acme-api' }),
    entry({ type: 'assistant', cwd: '/srv/work/other-repo' }),
  ];
  assert.equal(historyProject(lines), '/srv/work/acme-api');
});

test('historyProject: a repo name with a dash survives (the folder name could not give it back)', () => {
  // On disk the transcript folder would be '-srv-work-acme-api', which is
  // also what '/srv/work/acme/api' becomes.
  assert.equal(historyProject([entry({ cwd: '/srv/work/acme-api' })]), '/srv/work/acme-api');
  assert.notEqual(
    historyProject([entry({ cwd: '/srv/work/acme-api' })]),
    historyProject([entry({ cwd: '/srv/work/acme/api' })])
  );
});

test("historyProject: no cwd anywhere gives 'general'", () => {
  assert.equal(historyProject([entry({ type: 'user', message: { content: 'hi' } })]), 'general');
  assert.equal(historyProject([entry({ cwd: '   ' })]), 'general');
  assert.equal(historyProject(['null', '[]', '"text"']), 'general');
});

test("historyProject: empty and odd inputs give 'general'", () => {
  assert.equal(historyProject([]), 'general');
  assert.equal(historyProject(['']), 'general');
  assert.equal(historyProject(undefined), 'general');
  assert.equal(historyProject(null), 'general');
  assert.equal(historyProject('not an array'), 'general');
});

test('ingest-history.js writes the project on the neurons it creates', () => {
  // The script connects to Neo4j on import, so it is read, not imported.
  const src = readFileSync(fileURLToPath(new URL('../ingest-history.js', import.meta.url)), 'utf8');
  assert.match(src, /const project = historyProject\(lines\);/);
  assert.match(src, /source_session: \$sessionId, project: \$project/);
  assert.match(src, /sessionId: session\.id, project\b/);
});
