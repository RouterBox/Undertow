// Smoke tests for Undertow's core contracts.
//
// Pure-function tests that run without a Neo4j connection or .env file. These
// verify the most-load-bearing invariants — the project key contract and
// neuron-in-project filtering — that downstream daemons depend on.
//
// Run:
//   cd service && npm test
//
// Note: these run with no network and no DB. End-to-end tests against a live
// Neo4j + service belong in a separate integration suite.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mapCwdToProject, isNeuronInProject } from '../daemons/impulse.js';

// --- mapCwdToProject ---

test('mapCwdToProject: null/empty returns null', () => {
  assert.strictEqual(mapCwdToProject(null), null);
  assert.strictEqual(mapCwdToProject(undefined), null);
  assert.strictEqual(mapCwdToProject(''), null);
  assert.strictEqual(mapCwdToProject('   '), null);
});

test('mapCwdToProject: lowercases and trims', () => {
  assert.strictEqual(mapCwdToProject('AcmeApi'), 'acmeapi');
  assert.strictEqual(mapCwdToProject('  YourProject  '), 'yourproject');
  assert.strictEqual(mapCwdToProject('UPPER'), 'upper');
});

test('mapCwdToProject: passes paths through verbatim — no folder extraction', () => {
  // The contract is: cwd IS the key. No regex, no alias, no github/ assumption.
  // Two different paths produce two different keys, even if they share a basename.
  const a = mapCwdToProject('C:/work/auth-service');
  const b = mapCwdToProject('D:/projects/auth-service');
  assert.strictEqual(a, 'c:/work/auth-service');
  assert.strictEqual(b, 'd:/projects/auth-service');
  assert.notStrictEqual(a, b, 'distinct paths must produce distinct keys');
});

test('mapCwdToProject: same workspace produces same key across calls', () => {
  // Stable fingerprint — the only invariant downstream daemons rely on.
  const a = mapCwdToProject('/home/user/MyApp');
  const b = mapCwdToProject('/home/user/MyApp');
  assert.strictEqual(a, b);
});

test('mapCwdToProject: bare names from clients pass through', () => {
  // A client that builds its own payload may send a short identifier directly.
  assert.strictEqual(mapCwdToProject('acme-api'), 'acme-api');
  assert.strictEqual(mapCwdToProject('discord-bot'), 'discord-bot');
});

// --- isNeuronInProject ---

test('isNeuronInProject: null projectTag returns true (no filter)', () => {
  assert.strictEqual(isNeuronInProject({ project: 'webshop' }, null), true);
  assert.strictEqual(isNeuronInProject({ project: 'webshop' }, undefined), true);
});

test('isNeuronInProject: same project returns true', () => {
  assert.strictEqual(isNeuronInProject({ project: 'inventory' }, 'inventory'), true);
});

test('isNeuronInProject: different project returns false (cross-domain)', () => {
  assert.strictEqual(isNeuronInProject({ project: 'webshop' }, 'inventory'), false);
});

test('isNeuronInProject: general-tagged neurons always pass', () => {
  // "general" is the catch-all bucket — always relevant.
  assert.strictEqual(isNeuronInProject({ project: 'general' }, 'inventory'), true);
  assert.strictEqual(isNeuronInProject({ project: 'general' }, 'webshop'), true);
});

test('isNeuronInProject: untagged neurons default to general (always pass)', () => {
  assert.strictEqual(isNeuronInProject({}, 'inventory'), true);
  assert.strictEqual(isNeuronInProject({ project: undefined }, 'inventory'), true);
});

test('isNeuronInProject: a folder above or below the session folder is the same project', () => {
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app/service' }, '/home/name/app'), true, 'made in a subfolder, recalled in the parent');
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app' }, '/home/name/app/service/test'), true, 'made in the parent, recalled in a subfolder');
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app/' }, '/home/name/app'), true, 'a trailing separator does not matter');
});

test('isNeuronInProject: sibling folders are different projects', () => {
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app/service' }, '/home/name/app/docs'), false);
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app' }, '/home/name/site'), false);
});

test('isNeuronInProject: a shared prefix that does not end on a path boundary is no match', () => {
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app2' }, '/home/name/app'), false);
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app' }, '/home/name/app2/service'), false);
  assert.strictEqual(isNeuronInProject({ project: 'inventory-tools' }, 'inventory'), false);
});

test('isNeuronInProject: Windows separators, in either key', () => {
  assert.strictEqual(isNeuronInProject({ project: 'd:\\work\\app\\service' }, 'd:\\work\\app'), true);
  assert.strictEqual(isNeuronInProject({ project: 'd:\\work\\app' }, 'd:/work/app/service'), true, 'mixed separators');
  assert.strictEqual(isNeuronInProject({ project: 'd:\\work\\app2' }, 'd:\\work\\app'), false);
  assert.strictEqual(isNeuronInProject({ project: 'd:\\work\\app\\' }, 'd:\\work\\app'), true);
  assert.strictEqual(isNeuronInProject({ project: '\\\\srv\\share\\app\\docs' }, '\\\\srv\\share\\app'), true, 'a folder on a share');
});

// A folder less than three segments deep is above many projects, not one of
// them: it matches itself and nothing below it.
for (const [what, shallow, below] of [
  ['the filesystem root', '/', '/home/name/app'],
  ['a drive root', 'c:\\', 'c:\\work\\app'],
  ['a drive root without its separator', 'c:', 'c:\\work\\app'],
  ['a folder directly under a drive', 'c:\\work', 'c:\\work\\app'],
  ['a share root', '\\\\srv', '\\\\srv\\share\\app'],
  ['a share', '\\\\srv\\share', '\\\\srv\\share\\app'],
  ['/home', '/home', '/home/name/app'],
  ['a home directory', '/home/name', '/home/name/app'],
  ['a Windows home directory (three segments)', 'c:\\users\\name', 'c:\\users\\name\\app'],
  ['a Windows home directory, forward slashes and mixed case', 'C:/Users/NAME', 'c:/users/name/work/app'],
  ['a macOS home directory', '/Users/name', '/Users/name/app'],
  ['a Windows home directory seen from WSL', '/mnt/c/Users/name', '/mnt/c/users/name/app'],
  ['a bare identifier', 'inventory', 'inventory/tools']
]) {
  test(`isNeuronInProject: ${what} matches itself, not what is below it`, () => {
    assert.strictEqual(isNeuronInProject({ project: below }, shallow), false, 'session in the shallow folder, neuron from below');
    assert.strictEqual(isNeuronInProject({ project: shallow }, below), false, 'neuron from the shallow folder, session below');
    assert.strictEqual(isNeuronInProject({ project: shallow }, shallow), true);
  });
}

test('isNeuronInProject: an ordinary repository path matches its subfolders', () => {
  assert.strictEqual(isNeuronInProject({ project: 'c:\\work\\app\\service\\test' }, 'c:\\work\\app'), true);
  assert.strictEqual(isNeuronInProject({ project: '/home/name/app' }, '/home/name/app/docs'), true);
  assert.strictEqual(isNeuronInProject({ project: 'c:\\users\\name\\app\\src' }, 'c:\\users\\name\\app'), true);
  assert.strictEqual(isNeuronInProject({ project: '/mnt/c/users/name/app/src' }, '/mnt/c/users/name/app'), true);
});

test('isNeuronInProject: a project folder named home or users is not a home directory', () => {
  // Only /home/<name> at the filesystem root and <drive>:/users/<name> (or
  // /Users/<name>, /mnt/<drive>/users/<name>) are home directories.
  assert.strictEqual(isNeuronInProject({ project: 'd:/home/name/src' }, 'd:/home/name'), true, 'a folder named home on a drive holds projects');
  assert.strictEqual(isNeuronInProject({ project: 'd:\\home\\name' }, 'd:\\home\\name\\docs'), true);
  assert.strictEqual(isNeuronInProject({ project: '/srv/users/app/src' }, '/srv/users/app'), true, '/srv/users/app is a project');
});
