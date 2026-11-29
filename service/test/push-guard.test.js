// scripts/pre-push-guard.sh: the push guard reads what the pushed commits add
// (lines, messages, identity, paths) and refuses the push on a hit.
// Each test builds its own git repository under os.tmpdir() and runs the script
// there the way git runs a pre-push hook, with an empty git configuration. The
// real repository, its hooks and its configuration are never touched.
// Strings the guard looks for are assembled at run time, so this file passes
// the guard itself.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');
const GUARD = join(SCRIPTS, 'pre-push-guard.sh').replace(/\\/g, '/');
const ZERO = '0'.repeat(40);
const NOREPLY = 'tester@users.noreply.github.com';
const PUBLIC_URL = 'https://example.invalid/public.git';
const PRIVATE_URL = 'https://example.invalid/private.git';

// Without a POSIX shell on PATH (plain cmd.exe) the script cannot run at all.
const skip = spawnSync('sh', ['-c', 'exit 0']).status === 0 ? false : 'no sh on PATH';

const made = [];
after(() => { for (const d of made) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

function tempDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `undertow-guard-${tag}-`));
  made.push(d);
  return d;
}

const HOME = tempDir('home');
const SCRATCH = tempDir('scratch');

function env(extra = {}) {
  const e = {
    ...process.env,
    HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(HOME, 'no-gitconfig'),
    GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: NOREPLY,
    GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: NOREPLY,
    TMPDIR: SCRATCH.replace(/\\/g, '/'),
    ...extra
  };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'UNDERTOW_GUARD_ALLOW']) if (!(k in extra)) delete e[k];
  return e;
}

function git(dir, args, extraEnv) {
  const r = spawnSync('git', args, { cwd: dir, env: env(extraEnv), encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// A repository with one clean commit (`base`) to push on top of.
function repo() {
  const dir = tempDir('repo');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  const r = { dir, hooks: join(dir, '.git', 'hooks') };
  mkdirSync(r.hooks, { recursive: true });
  r.base = commit(r, { 'README.md': 'a readme\n' }, { message: 'base' });
  return r;
}

function commit(r, files, { message = 'a change', extraEnv, remove = [] } = {}) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(r.dir, name)), { recursive: true });
    writeFileSync(join(r.dir, name), text);
  }
  for (const name of remove) git(r.dir, ['rm', '-q', name]);
  git(r.dir, ['add', '-A']);
  git(r.dir, ['commit', '-q', '-m', message], extraEnv);
  return git(r.dir, ['rev-parse', 'HEAD']);
}

const short = (r, sha) => git(r.dir, ['rev-parse', '--short', sha]);

// Runs the guard as git would for `git push <remote> <to>`, the remote ref being at `from`.
function guard(r, { from = r.base, to, remote = 'origin', url = PUBLIC_URL, extraEnv } = {}) {
  const tip = to || git(r.dir, ['rev-parse', 'HEAD']);
  const out = spawnSync('sh', [GUARD, remote, url], {
    cwd: r.dir, env: env(extraEnv), encoding: 'utf8',
    input: `refs/heads/work ${tip} refs/heads/work ${from}\n`
  });
  return { status: out.status, err: out.stderr };
}

const userPath = (...parts) => parts.join('/');           // e.g. userPath('', 'home', 'someone')
const winPath = (sep) => ['C:', 'Users', 'someone', 'notes.txt'].join(sep);

test('a clean push passes, placeholders and invented test ids included', { skip }, () => {
  const r = repo();
  commit(r, {
    'docs/guide.md': [
      'Put the file in ' + userPath('', 'home', '<you>', 'undertow') + ' or ' + userPath('C:', 'Users', 'YOU', 'undertow') + '.',
      'On Linux that is ' + userPath('', 'home', 'username') + '; $HOME works too.',
      'An invented id: 00000000-0000-4000-8000-00000000000a',
      'Served from https://example.com/home/index.html',
      'ANTHROPIC_API_KEY=sk-ant-...'
    ].join('\n') + '\n'
  }, { message: 'Docs: add a guide' });
  const out = guard(r);
  assert.equal(out.status, 0, out.err);
  assert.equal(out.err, '');
  assert.deepEqual(readdirSync(SCRATCH), [], 'the guard removes its temporary files');
});

test('a path under a user folder in an added line is refused, with commit, file, line and text', { skip }, () => {
  const paths = [
    winPath('\\'), winPath('/'), winPath('\\\\'),
    userPath('', 'c', 'Users', 'someone', 'x'),
    userPath('', 'home', 'someone', 'x'),
    userPath('', 'Users', 'someone', 'x'),
    'C-' + '-Users-someone-project'
  ];
  const r = repo();
  let from = r.base;
  for (const p of paths) {
    const sha = commit(r, { 'notes.md': `first line\nsee ${p} for details\n` });
    const out = guard(r, { from });
    assert.equal(out.status, 1, `not refused: ${p}`);
    assert.ok(out.err.includes(`${short(r, sha)} notes.md:2: path under a user folder: `), out.err);
    assert.ok(out.err.includes('someone'), out.err);
    from = sha;
  }
});

test('other built-in shapes in added lines are refused', { skip }, () => {
  const cases = {
    'UUID-shaped id': randomUUID(),
    'session link': 'https://claude.ai/code/' + 'session_' + '01ABCDEF',
    'secret shape': 'sk-' + 'ant-' + 'api03abcdef',
    'secret shape 2': 'gh' + 'p_' + 'a1'.repeat(18),
    'secret shape 3': 'github_' + 'pat_' + 'a1'.repeat(11),
    'secret shape 4': 'AI' + 'za' + 'b'.repeat(35),
    'secret shape 5': 'xox' + 'b-' + '1234567890-abc',
    'secret shape 6': '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----'
  };
  const r = repo();
  let from = r.base;
  for (const [label, text] of Object.entries(cases)) {
    const sha = commit(r, { 'config.txt': `value = ${text}\n` }, { message: `set ${label.replace(/\W/g, ' ')}` });
    const out = guard(r, { from });
    assert.equal(out.status, 1, `not refused: ${label}`);
    assert.ok(out.err.includes(`${short(r, sha)} config.txt:1: ${label.replace(/ \d$/, '')}: `), out.err);
    from = sha;
  }
});

test('a private pattern from the local file is refused; the pattern itself is never printed', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-patterns'), '# names of this deployment\r\n\r\nzebra[- ]?project\r\nquagga\n');
  const sha = commit(r, { 'plan.md': 'the plan\nship the ZebraProject next week\n' });
  const out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, sha)} plan.md:2: private pattern: ZebraProject`), out.err);
  assert.ok(!out.err.includes('zebra[') && !out.err.includes('quagga'), 'patterns are not printed');
});

test('an invalid private pattern refuses the push (fail closed)', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-patterns'), 'broken(\n');
  commit(r, { 'plan.md': 'nothing special\n' });
  const out = guard(r);
  assert.equal(out.status, 1);
  assert.match(out.err, /push refused/);
  assert.ok(!out.err.includes('broken('));
});

test('a private path is refused: exact path, or anything under a directory line', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-paths'), 'ops/runbook.md\nvault/\n');
  const exact = commit(r, { 'ops/runbook.md': 'steps\n' });
  let out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, exact)} private path: ops/runbook.md`), out.err);

  const under = commit(r, { 'vault/a/b.txt': 'x\n' });
  out = guard(r, { from: exact });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, under)} private path: vault/a/b.txt`), out.err);

  // Near misses, and a commit that only deletes the private files, pass.
  const near = commit(r, { 'ops/runbook.md.txt': 'x\n', 'vault.md': 'x\n' });
  assert.equal(guard(r, { from: under }).status, 0);
  commit(r, {}, { remove: ['ops/runbook.md', 'vault/a/b.txt'], message: 'remove them' });
  assert.equal(guard(r, { from: near }).status, 0);
});

test('an author or committer e-mail that is not a GitHub no-reply address is refused', { skip }, () => {
  const personal = ['someone', 'example.com'].join('@');
  for (const [who, extraEnv] of [['author', { GIT_AUTHOR_EMAIL: personal }], ['committer', { GIT_COMMITTER_EMAIL: personal }]]) {
    const r = repo();
    const sha = commit(r, { 'a.txt': 'fine\n' }, { extraEnv });
    const out = guard(r);
    assert.equal(out.status, 1, who);
    assert.ok(out.err.includes(`${short(r, sha)} ${who} e-mail is not a GitHub no-reply address: ${personal}`), out.err);
    assert.equal(out.err.split('\n').filter(l => l.includes('e-mail is not')).length, 1, `only the ${who}`);
  }
});

test('a hit in a commit message is refused', { skip }, () => {
  const r = repo();
  const id = randomUUID();
  const sha = commit(r, { 'a.txt': 'fine\n' }, { message: `Fix the thing\n\nSeen in session ${id}.` });
  const out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, sha)} (commit message):3: UUID-shaped id: ${id}`), out.err);
});

test('removed lines do not trigger', { skip }, () => {
  const r = repo();
  const dirty = commit(r, { 'notes.md': `keep\nold ${winPath('/')} ${randomUUID()}\n` });
  assert.equal(guard(r).status, 1, 'adding it is refused');
  commit(r, { 'notes.md': 'keep\n' }, { message: 'remove the line' });
  const out = guard(r, { from: dirty });
  assert.equal(out.status, 0, out.err);
});

test('a git failure refuses the push', { skip }, () => {
  const r = repo();
  commit(r, { 'a.txt': 'fine\n' });
  const out = guard(r, { from: 'deadbeef'.repeat(5) });
  assert.equal(out.status, 1);
  assert.match(out.err, /cannot list the commits/);
  assert.match(out.err, /push refused/);
  assert.deepEqual(readdirSync(SCRATCH), []);

  const outside = spawnSync('sh', [GUARD, 'origin', PUBLIC_URL], { cwd: tempDir('norepo'), env: env({ GIT_CEILING_DIRECTORIES: tmpdir() }), encoding: 'utf8', input: '' });
  assert.equal(outside.status, 1);
});

test('UNDERTOW_GUARD_ALLOW skips exactly the commits named by full hash', { skip }, () => {
  const r = repo();
  const sha = commit(r, { 'notes.md': `see ${winPath('/')}\n` });
  assert.equal(guard(r).status, 1);
  assert.equal(guard(r, { extraEnv: { UNDERTOW_GUARD_ALLOW: short(r, sha) } }).status, 1, 'a short hash is not enough');
  const allowed = guard(r, { extraEnv: { UNDERTOW_GUARD_ALLOW: sha } });
  assert.equal(allowed.status, 0, allowed.err);
  assert.match(allowed.err, /not checked: listed in UNDERTOW_GUARD_ALLOW/);

  const second = commit(r, { 'more.md': `and ${userPath('', 'home', 'someone', 'x')}\n` });
  assert.equal(guard(r, { extraEnv: { UNDERTOW_GUARD_ALLOW: sha } }).status, 1, 'the other commit is still checked');
  assert.equal(guard(r, { extraEnv: { UNDERTOW_GUARD_ALLOW: `${sha}, ${second}` } }).status, 0);
});

test('a new ref is checked back to what the checked remotes already have', { skip }, () => {
  const r = repo();
  git(r.dir, ['remote', 'add', 'origin', PUBLIC_URL]);
  git(r.dir, ['remote', 'add', 'vault', PRIVATE_URL]);
  const old = commit(r, { 'old.md': `long ago: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/origin/main', old]);
  commit(r, { 'new.md': 'clean\n' });
  let out = guard(r, { from: ZERO });
  assert.equal(out.status, 0, `what origin already has is not checked again: ${out.err}`);

  // Pushed by URL instead of by name: the same rule.
  assert.equal(guard(r, { from: ZERO, remote: PUBLIC_URL }).status, 0);

  // A commit that only the private remote has is new to the public one.
  writeFileSync(join(r.hooks, 'private-remotes'), `# the private mirror\n${PRIVATE_URL}\n`);
  const priv = commit(r, { 'p.md': `private: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/vault/main', priv]);
  out = guard(r, { from: ZERO });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, priv)} p.md:1:`), out.err);

  // The private remote itself is not checked.
  out = guard(r, { from: ZERO, remote: 'vault', url: PRIVATE_URL });
  assert.equal(out.status, 0, out.err);
  // A remote that is merely named like it, with another URL, is.
  assert.equal(guard(r, { from: ZERO, remote: 'vault', url: 'https://example.invalid/elsewhere.git' }).status, 1);
});

test('a merge is checked for what it adds itself, not for what it merges', { skip }, () => {
  const r = repo();
  const main = git(r.dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const start = commit(r, { 'f.txt': 'one\ntwo\nthree\n' });
  git(r.dir, ['checkout', '-q', '-b', 'side']);
  commit(r, { 'f.txt': 'one\nTWO side\nthree\n', 'side.md': `side: ${winPath('/')}\n` });
  git(r.dir, ['checkout', '-q', main]);
  const mainTip = commit(r, { 'f.txt': 'one\nTWO main\nthree\n' });
  const merged = spawnSync('git', ['merge', '-q', 'side'], { cwd: r.dir, env: env(), encoding: 'utf8' });
  assert.notEqual(merged.status, 0, 'the merge conflicts');

  // Resolution adds a line of its own: reported against the merge commit.
  const merge = commit(r, { 'f.txt': `one\nTWO both ${userPath('', 'home', 'someone', 'x')}\nthree\n` }, { message: 'merge side' });
  const out = guard(r, { from: mainTip, extraEnv: { UNDERTOW_GUARD_ALLOW: git(r.dir, ['rev-parse', 'side']) } });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, merge)} f.txt:2: path under a user folder`), out.err);
  assert.equal(out.err.split('\n').filter(l => l.includes('path under a user folder')).length, 1, 'side.md is not reported against the merge');

  // The side branch's own commit is in the pushed range and is reported as itself.
  const all = guard(r, { from: start });
  assert.ok(all.err.includes(`${short(r, git(r.dir, ['rev-parse', 'side']))} side.md:1:`), all.err);
});

test('install-hooks.sh installs the guard, keeps a previous hook aside, and git push then runs it', { skip }, () => {
  const r = repo();
  mkdirSync(join(r.dir, 'scripts'));
  for (const f of ['pre-push-guard.sh', 'install-hooks.sh']) copyFileSync(join(SCRIPTS, f), join(r.dir, 'scripts', f));
  commit(r, {}, { message: 'add the scripts' });
  writeFileSync(join(r.hooks, 'pre-push'), '#!/bin/sh\nexit 0\n');

  const install = spawnSync('sh', ['scripts/install-hooks.sh'], { cwd: r.dir, env: env(), encoding: 'utf8' });
  assert.equal(install.status, 0, install.stderr);
  assert.equal(readFileSync(join(r.hooks, 'pre-push'), 'utf8'), readFileSync(join(SCRIPTS, 'pre-push-guard.sh'), 'utf8'));
  assert.ok(existsSync(join(r.hooks, 'pre-push.before-guard')), 'the previous hook is kept aside');
  assert.equal(spawnSync('sh', ['scripts/install-hooks.sh'], { cwd: r.dir, env: env() }).status, 0, 'installing again is fine');

  const bare = tempDir('remote');
  git(bare, ['init', '-q', '--bare']);
  git(r.dir, ['remote', 'add', 'origin', bare]);
  const push = (...args) => spawnSync('git', ['push', '-q', 'origin', ...args], { cwd: r.dir, env: env(), encoding: 'utf8' });

  assert.equal(push('HEAD:refs/heads/work').status, 0, 'a clean push goes through');
  const sha = commit(r, { 'notes.md': `see ${winPath('/')}\n` });
  const refused = push('HEAD:refs/heads/work');
  assert.notEqual(refused.status, 0);
  assert.ok(refused.stderr.includes(`${short(r, sha)} notes.md:1: path under a user folder`), refused.stderr);
  assert.equal(git(bare, ['rev-parse', 'refs/heads/work']), git(r.dir, ['rev-parse', 'HEAD~1']), 'the remote did not move');
});

// A bare remote with master and a feature branch. Upstream then gains a commit
// that would be refused on its own (its author e-mail), made in another clone
// and fetched here, and the feature branch is rebased onto it. `oldTip` is
// where the remote's feature branch still is: the push is a forced update.
function rebasedFeature() {
  const r = repo();
  const bare = tempDir('remote');
  git(bare, ['init', '-q', '--bare']);
  git(r.dir, ['remote', 'add', 'origin', bare]);
  git(r.dir, ['push', '-q', 'origin', 'HEAD:refs/heads/master']);
  git(r.dir, ['checkout', '-q', '-b', 'feature']);
  const oldTip = commit(r, { 'feature.md': 'the feature\n' }, { message: 'add the feature' });
  git(r.dir, ['push', '-q', 'origin', 'feature']);

  const other = { dir: tempDir('other') };
  git(other.dir, ['clone', '-q', bare, '.']);
  git(other.dir, ['config', 'core.autocrlf', 'false']);
  const upstream = commit(other, { 'upstream.md': 'upstream work\n' }, {
    message: 'upstream work', extraEnv: { GIT_AUTHOR_EMAIL: ['someone', 'example.com'].join('@') }
  });
  git(other.dir, ['push', '-q', 'origin', 'HEAD:refs/heads/master']);

  git(r.dir, ['fetch', '-q', 'origin']);
  git(r.dir, ['rebase', '-q', 'origin/master']);
  assert.equal(git(r.dir, ['rev-parse', 'HEAD~1']), upstream, 'the feature commit now sits on the upstream commit');
  assert.equal(git(r.dir, ['rev-parse', 'refs/remotes/origin/feature']), oldTip);
  return { r, oldTip, upstream };
}

test('a rebased branch pushed again is judged on its own commits, not on the upstream ones it now sits on', { skip }, () => {
  const { r, oldTip } = rebasedFeature();
  const out = guard(r, { from: oldTip });
  assert.equal(out.status, 0, `the upstream commit is already on the remote and is not checked again: ${out.err}`);
  assert.equal(out.err, '');
});

test('a rebased branch with a problem in its own commit is refused, naming only that commit', { skip }, () => {
  const { r, oldTip, upstream } = rebasedFeature();
  const own = commit(r, { 'notes.md': `see ${winPath('/')}\n` });
  const out = guard(r, { from: oldTip });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, own)} notes.md:1: path under a user folder`), out.err);
  assert.ok(!out.err.includes(short(r, upstream)), `the upstream commit is not named: ${out.err}`);
  assert.ok(!out.err.includes('e-mail is not'), out.err);
});

test('on an existing ref, a commit that only a private remote has is still checked', { skip }, () => {
  const r = repo();
  git(r.dir, ['remote', 'add', 'origin', PUBLIC_URL]);
  git(r.dir, ['remote', 'add', 'vault', PRIVATE_URL]);
  writeFileSync(join(r.hooks, 'private-remotes'), `${PRIVATE_URL}\n`);
  const priv = commit(r, { 'p.md': `private: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/vault/main', priv]);
  commit(r, { 'new.md': 'clean\n' });
  const out = guard(r);                       // the remote ref is at `base`
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, priv)} p.md:1:`), out.err);

  // The same commit on a tracking ref of the checked remote is already public there.
  git(r.dir, ['update-ref', 'refs/remotes/origin/main', priv]);
  assert.equal(guard(r).status, 0);
});

test('an existing ref whose remote commit is not in the local repository is refused', { skip }, () => {
  const { r } = rebasedFeature();
  const out = guard(r, { from: 'deadbeef'.repeat(5) });
  assert.equal(out.status, 1);
  assert.match(out.err, /cannot list the commits of refs\/heads\/work since the remote's deadbeef.* \(fetch first\?\)/);
  assert.match(out.err, /push refused/);
  assert.deepEqual(readdirSync(SCRATCH), []);
});
