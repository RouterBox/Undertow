// scripts/pre-push-guard.sh: the push guard reads what the pushed commits and
// annotated tags add (lines, messages, identity, paths, binary files) and
// refuses the push on a hit.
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
const OTHER_URL = 'https://example.invalid/other.git';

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
function guard(r, { from = r.base, to, remote = 'origin', url = PUBLIC_URL, ref = 'refs/heads/work', extraEnv } = {}) {
  const tip = to || git(r.dir, ['rev-parse', 'HEAD']);
  const out = spawnSync('sh', [GUARD, remote, url], {
    cwd: r.dir, env: env(extraEnv), encoding: 'utf8',
    input: `${ref} ${tip} ${ref} ${from}\n`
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
    'C-' + '-Users-someone-project',
    // Lower-cased Windows spellings, as tools that normalise paths write them.
    winPath('/').toLowerCase(), winPath('\\').toLowerCase(), winPath('\\\\').toLowerCase(),
    userPath('', 'c', 'users', 'someone', 'x'),
    userPath('', 'mnt', 'c', 'users', 'someone', 'x'),
    'D:' + '/USERS/someone/x',
    'c-' + '-users-someone-project'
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

test('without a drive, only the macOS and Linux spellings of a user folder are refused', { skip }, () => {
  const r = repo();
  commit(r, { 'api.md': [
    'GET ' + userPath('', 'users', '42', 'orders'),
    'GET ' + userPath('', 'api', 'users', 'someone'),
    'see https://example.com' + userPath('', 'c', 'users', 'someone'),
    'the ' + userPath('', 'Home', 'index') + ' page'
  ].join('\n') + '\n' });
  const out = guard(r);
  assert.equal(out.status, 0, out.err);
});

// Each added secret shape: a value that is refused and near misses that are not.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const SECRET_SHAPES = {
  'AWS access key id': {
    hit: ['AK' + 'IA' + 'ABCDEFGH12345678', 'AS' + 'IA' + 'ABCDEFGH12345678'],
    miss: ['AK' + 'IA' + 'ABCDEFGH1234', 'AK' + 'IA' + 'abcdefgh12345678', 'XAK' + 'IA' + 'ABCDEFGH12345678', 'AK' + 'IA' + 'ABCDEFGH12345678ABCD']
  },
  'JSON Web Token': {
    hit: [[b64({ alg: 'HS256', typ: 'JWT' }), b64({ sub: 'service', role: 'admin' }), 'c2lnbmF0dXJl' + 'x'.repeat(20)].join('.')],
    miss: [b64({ alg: 'HS256', typ: 'JWT' }), b64({ alg: 'HS256', typ: 'JWT' }) + '.payload.signature', 'ey' + 'J.ey' + 'J.sig']
  },
  'workspace token': {
    hit: ['xox' + 'e-' + '1234567890-abc', 'xox' + 'o-' + '1234567890-abc'],
    miss: ['xox' + 'b-' + 'short', 'xox' + '-1234567890-abc']
  },
  'sk- key with a known infix': {
    hit: ['sk-' + 'proj-' + 'a1B2_c3-'.repeat(5), 'sk-' + 'or-v1-' + 'a1b2c3d4'.repeat(8)],
    miss: ['sk-' + 'proj-' + '...', 'sk-' + 'proj-' + 'YOUR_KEY_HERE', 'OPENAI_API_KEY=sk-' + 'proj-' + '<key>']
  },
  'bare sk- key': {
    hit: ['sk-' + 'a1B2c3D4'.repeat(6)],
    miss: ['sk-' + 'a1B2c3D4'.repeat(3), 'ta' + 'sk-' + 'a1B2c3D4'.repeat(6), 'sk-' + 'spinner-fading-circle-animation-delay-keyframes']
  },
  'sk_ or rk_ key': {
    hit: ['sk_' + 'live_' + 'a1B2c3D4'.repeat(3), 'rk_' + 'test_' + 'a1B2c3D4'.repeat(3)],
    miss: ['sk_' + 'live_' + '...', 'sk_' + 'live_' + 'YOUR_KEY', 'ta' + 'sk_' + 'live_' + 'a1B2c3D4'.repeat(3), 'sk_' + 'prod_' + 'a1B2c3D4'.repeat(3)]
  },
  'pplx- key': {
    hit: ['pp' + 'lx-' + 'a1b2c3d4'.repeat(6)],
    miss: ['pp' + 'lx-' + '...', 'pp' + 'lx-' + 'a1b2c3d4']
  },
  'more GitHub token prefixes': {
    hit: ['gh' + 'o_' + 'a1'.repeat(18), 'gh' + 's_' + 'a1'.repeat(18)],
    miss: ['gh' + 'o_' + 'short', 'gh' + 'x_' + 'a1'.repeat(18)]
  },
  'PEM private key of any kind': {
    hit: ['-----BEGIN ' + 'PRIVATE KEY-----', '-----BEGIN ' + 'EC PRIVATE KEY-----', '-----BEGIN ' + 'ENCRYPTED PRIVATE KEY-----'],
    miss: ['-----BEGIN ' + 'PUBLIC KEY-----', '-----BEGIN ' + 'CERTIFICATE-----']
  },
  'database URL with a password': {
    hit: [
      'postgres' + '://app:' + 'Tr0ub4dor3' + '@db.internal:5432/app',
      'mongodb+srv' + '://svc:' + 'q9w8e7r6' + '@cluster0.example.net/x',
      'redis' + '://:' + 'q9w8e7r6' + '@cache:6379/0',
      'neo4j+s' + '://neo4j:' + 'q9w8e7r6' + '@graph.example.net'
    ],
    miss: [
      'postgres' + '://app:' + '${DB_PASS}' + '@db:5432/app',
      'postgres' + '://app:' + '<password>' + '@db:5432/app',
      'postgres' + '://user:' + 'password' + '@localhost/app',
      'postgres' + '://postgres:' + 'postgres' + '@localhost:5432/test',
      'postgresql' + '://localhost:5432/app',
      'redis' + '://localhost:6379/0 (ask ops@example.net)',
      'bolt' + '://localhost:7687',
      'https' + '://app:' + 'Tr0ub4dor3' + '.example.net/'
    ]
  }
};

for (const [shape, { hit, miss }] of Object.entries(SECRET_SHAPES)) {
  test(`secret shape, ${shape}: refused`, { skip }, () => {
    const r = repo();
    let from = r.base;
    for (const text of hit) {
      const sha = commit(r, { 'config.txt': `value = ${text}\n` });
      const out = guard(r, { from });
      assert.equal(out.status, 1, `not refused: ${text}`);
      assert.ok(out.err.includes(`${short(r, sha)} config.txt:1: secret shape: `), out.err);
      from = sha;
    }
  });

  test(`secret shape, ${shape}: near misses pass`, { skip }, () => {
    const r = repo();
    commit(r, { 'config.txt': miss.map(m => `value = ${m}`).join('\n') + '\n' });
    const out = guard(r);
    assert.equal(out.status, 0, out.err);
  });
}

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

test('no e-mail address is refused unless the local private-emails file lists it', { skip }, () => {
  const work = ['someone', 'corp.example.com'].join('@');
  const r = repo();
  commit(r, { 'a.txt': 'fine\n' }, { extraEnv: { GIT_AUTHOR_EMAIL: work, GIT_COMMITTER_EMAIL: work } });
  const out = guard(r);
  assert.equal(out.status, 0, out.err);
  assert.equal(out.err, '');
});

test('an author or committer e-mail that matches the local private-emails file is refused', { skip }, () => {
  const personal = ['Someone', 'mail.example.org'].join('@');
  for (const [who, extraEnv] of [['author', { GIT_AUTHOR_EMAIL: personal }], ['committer', { GIT_COMMITTER_EMAIL: personal }]]) {
    const r = repo();
    writeFileSync(join(r.hooks, 'private-emails'), '# personal addresses\r\n@MAIL\\.example\\.org$\r\n');
    const sha = commit(r, { 'a.txt': 'fine\n' }, { extraEnv });
    const out = guard(r);
    assert.equal(out.status, 1, who);
    assert.ok(out.err.includes(`${short(r, sha)} ${who} e-mail matches the local private-emails list: ${personal}`), out.err);
    assert.equal(out.err.split('\n').filter(l => l.includes('e-mail matches')).length, 1, `only the ${who}`);
    assert.ok(!out.err.includes('@MAIL'), 'patterns are not printed');
  }

  // An address the list does not match passes; a broken list refuses the push.
  const r = repo();
  writeFileSync(join(r.hooks, 'private-emails'), '@mail\\.example\\.org$\n');
  commit(r, { 'a.txt': 'fine\n' }, { extraEnv: { GIT_AUTHOR_EMAIL: ['someone', 'corp.example.com'].join('@') } });
  assert.equal(guard(r).status, 0);
  writeFileSync(join(r.hooks, 'private-emails'), 'broken(\n');
  const broken = guard(r);
  assert.equal(broken.status, 1);
  assert.match(broken.err, /push refused/);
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

test('a new ref is checked back to what the remote being pushed to already has', { skip }, () => {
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

  // Pushed to another URL, the same history is new there, whatever origin has.
  out = guard(r, { from: ZERO, remote: OTHER_URL, url: OTHER_URL });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, old)} old.md:1:`), out.err);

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

  // Once the remote has that commit (a reviewed exception), a new branch on top
  // of it is judged on its own commits: git hands the hook the remote's URL in
  // the form `git remote get-url` prints, so the remote's tracking refs count.
  const allowed = spawnSync('git', ['push', '-q', 'origin', 'HEAD:refs/heads/work'], { cwd: r.dir, env: env({ UNDERTOW_GUARD_ALLOW: sha }), encoding: 'utf8' });
  assert.equal(allowed.status, 0, allowed.stderr);
  commit(r, { 'more.md': 'clean\n' });
  const fresh = push('HEAD:refs/heads/another');
  assert.equal(fresh.status, 0, fresh.stderr);
});

// A bare remote with master and a feature branch. Upstream then gains a commit
// that would be refused on its own (a path under a user folder), made in
// another clone and fetched here, and the feature branch is rebased onto it.
// `oldTip` is where the remote's feature branch still is: the push is a forced
// update. `url` is the remote's URL as git hands it to the hook.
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
  const upstream = commit(other, { 'upstream.md': `upstream work in ${winPath('/')}\n` }, { message: 'upstream work' });
  git(other.dir, ['push', '-q', 'origin', 'HEAD:refs/heads/master']);

  git(r.dir, ['fetch', '-q', 'origin']);
  git(r.dir, ['rebase', '-q', 'origin/master']);
  assert.equal(git(r.dir, ['rev-parse', 'HEAD~1']), upstream, 'the feature commit now sits on the upstream commit');
  assert.equal(git(r.dir, ['rev-parse', 'refs/remotes/origin/feature']), oldTip);
  return { r, oldTip, upstream, url: git(r.dir, ['remote', 'get-url', '--push', 'origin']) };
}

test('a rebased branch pushed again is judged on its own commits, not on the upstream ones it now sits on', { skip }, () => {
  const { r, oldTip, url } = rebasedFeature();
  const out = guard(r, { from: oldTip, url });
  assert.equal(out.status, 0, `the upstream commit is already on the remote and is not checked again: ${out.err}`);
  assert.equal(out.err, '');
});

test('a rebased branch pushed to another remote is judged on the upstream commits too', { skip }, () => {
  const { r, oldTip, upstream } = rebasedFeature();
  git(r.dir, ['remote', 'add', 'mirror', OTHER_URL]);
  const out = guard(r, { from: oldTip, remote: 'mirror', url: OTHER_URL });
  assert.equal(out.status, 1, 'what origin has is new to the mirror');
  assert.ok(out.err.includes(`${short(r, upstream)} upstream.md:1: path under a user folder`), out.err);
});

test('a commit that only another remote has is checked, whether or not that remote is listed as private', { skip }, () => {
  for (const from of ['base', ZERO]) {
    const r = repo();
    git(r.dir, ['remote', 'add', 'origin', PUBLIC_URL]);
    git(r.dir, ['remote', 'add', 'internal', OTHER_URL]);
    const inner = commit(r, { 'i.md': `internal: ${winPath('/')}\n` });
    git(r.dir, ['update-ref', 'refs/remotes/internal/main', inner]);
    commit(r, { 'new.md': 'clean\n' });
    const out = guard(r, { from: from === 'base' ? r.base : from });
    assert.equal(out.status, 1, `not refused (remote ref at ${from})`);
    assert.ok(out.err.includes(`${short(r, inner)} i.md:1:`), out.err);
  }
});

test('tracking refs of a remote with separate fetch and push URLs excuse nothing', { skip }, () => {
  const r = repo();
  git(r.dir, ['remote', 'add', 'origin', OTHER_URL]);
  git(r.dir, ['remote', 'set-url', '--push', 'origin', PUBLIC_URL]);
  const fetched = commit(r, { 'u.md': `fetched: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/origin/main', fetched]);
  commit(r, { 'new.md': 'clean\n' });
  const out = guard(r, { from: ZERO });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, fetched)} u.md:1:`), out.err);
});

test('a rebased branch with a problem in its own commit is refused, naming only that commit', { skip }, () => {
  const { r, oldTip, upstream, url } = rebasedFeature();
  const own = commit(r, { 'notes.md': `see ${winPath('/')}\n` });
  const out = guard(r, { from: oldTip, url });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, own)} notes.md:1: path under a user folder`), out.err);
  assert.ok(!out.err.includes(short(r, upstream)), `the upstream commit is not named: ${out.err}`);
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

test('a private pattern is matched against the path of every changed file, once, binary files included', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-patterns'), 'zebra[- ]?project\n');
  const bin = commit(r, { 'art/ZebraProject-logo.bin': Buffer.from([0, 1, 2, 0, 255, 10, 0]) });
  let out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, bin)} art/ZebraProject-logo.bin (file path): private pattern: ZebraProject`), out.err);

  const text = commit(r, { 'zebra-project-notes.txt': 'one\ntwo\nthree\n' });
  out = guard(r, { from: bin });
  assert.equal(out.status, 1);
  assert.equal(out.err.split('\n').filter(l => l.includes('private pattern')).length, 1, `one hit for the path, not one per line: ${out.err}`);
  assert.ok(out.err.includes(`${short(r, text)} zebra-project-notes.txt (file path): private pattern: zebra-project`), out.err);

  // Deleting the files does not name their paths again.
  commit(r, {}, { remove: ['art/ZebraProject-logo.bin', 'zebra-project-notes.txt'], message: 'remove them' });
  assert.equal(guard(r, { from: text }).status, 0);
});

test('content git does not diff as text is read: binary files, UTF-16 text, files with the -diff attribute', { skip }, () => {
  const home = userPath('', 'home', 'someone', 'work');
  const cases = {
    'blob.bin': Buffer.concat([Buffer.from([0, 159, 146, 150, 0]), Buffer.from(`\nroot=${home}\n`), Buffer.from([0, 255])]),
    'notes-utf16.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`root=${home}\r\n`, 'utf16le')]),
    'data.dat': `root=${home}\n`
  };
  const r = repo();
  let from = commit(r, { '.gitattributes': '*.dat -diff\n' });
  for (const [name, content] of Object.entries(cases)) {
    const sha = commit(r, { [name]: content });
    const out = guard(r, { from });
    assert.equal(out.status, 1, `not refused: ${name}`);
    assert.ok(out.err.includes(`${short(r, sha)} ${name} (binary file): path under a user folder: `), out.err);
    assert.ok(out.err.includes('someone'), out.err);
    from = sha;
  }

  // A clean binary file passes, also next to a text file in the same commit.
  commit(r, { 'clean.bin': Buffer.from([0, 1, 2, 3, 0, 10, 13, 0]), 'clean.txt': 'fine\n' });
  const out = guard(r, { from });
  assert.equal(out.status, 0, out.err);
});

test('a merge is searched for the binary files it changes itself, not for the ones it merges', { skip }, () => {
  const r = repo();
  const main = git(r.dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  git(r.dir, ['checkout', '-q', '-b', 'side']);
  const side = commit(r, { 'side.bin': Buffer.concat([Buffer.from([0]), Buffer.from(userPath('', 'home', 'someone', 'x'))]) });
  git(r.dir, ['checkout', '-q', main]);
  const mainTip = commit(r, { 'main.txt': 'main\n' });
  git(r.dir, ['merge', '-q', '--no-ff', '--no-commit', 'side']);
  const merge = commit(r, { 'merge.bin': Buffer.concat([Buffer.from([0]), Buffer.from(userPath('', 'home', 'someone', 'y'))]) }, { message: 'merge side' });
  const out = guard(r, { from: mainTip, extraEnv: { UNDERTOW_GUARD_ALLOW: side } });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${short(r, merge)} merge.bin (binary file): path under a user folder`), out.err);
  assert.ok(!out.err.includes('side.bin'), `side.bin is not reported against the merge: ${out.err}`);
});

test('the message and tagger of an annotated tag are read', { skip }, () => {
  const r = repo();
  const id = randomUUID();
  const tagger = ['Someone', 'mail.example.org'].join('@');
  git(r.dir, ['tag', '-a', 'v1', '-m', `Release one\n\nBuilt in session ${id}.`], { GIT_COMMITTER_EMAIL: tagger });
  const tag = git(r.dir, ['rev-parse', 'refs/tags/v1']);
  const push = (extra = {}) => guard(r, { from: ZERO, to: tag, ref: 'refs/tags/v1', ...extra });

  let out = push();
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`tag v1 (tag message):3: UUID-shaped id: ${id}`), out.err);
  assert.ok(!out.err.includes('e-mail'), out.err);

  writeFileSync(join(r.hooks, 'private-emails'), '@mail\\.example\\.org$\n');
  out = push();
  assert.ok(out.err.includes(`tag v1 tagger e-mail matches the local private-emails list: ${tagger}`), out.err);

  // The reviewed exception names the tag object by its full hash.
  out = push({ extraEnv: { UNDERTOW_GUARD_ALLOW: tag } });
  assert.equal(out.status, 0, out.err);
  assert.match(out.err, /tag object .* not checked: listed in UNDERTOW_GUARD_ALLOW/);

  // A clean annotated tag and a lightweight tag pass.
  git(r.dir, ['tag', '-a', 'v2', '-m', 'Release two']);
  assert.equal(guard(r, { from: ZERO, to: git(r.dir, ['rev-parse', 'refs/tags/v2']), ref: 'refs/tags/v2' }).status, 0);
  git(r.dir, ['tag', 'light']);
  assert.equal(guard(r, { from: ZERO, to: git(r.dir, ['rev-parse', 'refs/tags/light']), ref: 'refs/tags/light' }).status, 0);
});
