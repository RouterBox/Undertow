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

// Every report names a commit by its full hash, so it can be copied into UNDERTOW_GUARD_ALLOW.
const full = (r, sha) => git(r.dir, ['rev-parse', sha]);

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
    assert.ok(out.err.includes(`${full(r,sha)} notes.md:2: path under a user folder: `), out.err);
    assert.ok(out.err.includes('someone'), out.err);
    from = sha;
  }
});

// One commit per line: `refused` lines must each be refused, `passes` lines pass together.
function eachWay(file, { refused = [], passes = [] }, label) {
  const r = repo();
  let from = r.base;
  if (passes.length) {
    from = commit(r, { [file]: passes.join('\n') + '\n' });
    const out = guard(r);
    assert.equal(out.status, 0, `refused, but ordinary: ${out.err}`);
  }
  for (const text of refused) {
    const sha = commit(r, { [file]: `${text}\n` });
    const out = guard(r, { from });
    assert.equal(out.status, 1, `not refused: ${text}`);
    assert.ok(out.err.includes(`${full(r,sha)} ${file}:1: ${label}: `), out.err);
    from = sha;
  }
}

test('user folder: ordinary routes, service accounts and shared folders pass; a personal folder is refused', { skip }, () => {
  const home = (...p) => userPath('', 'home', ...p);
  const users = (...p) => userPath('', 'Users', ...p);
  eachWay('app.txt', {
    passes: [
      `path: '${home('dashboard')}'`,
      `href="${home('settings')}"`,
      'GET ' + users('42'),
      'GET ' + users('42', 'orders'),
      'GET ' + userPath('', 'users', 'someone', 'orders'),
      'WORKDIR ' + home('node', 'app'),
      home('runner', '.npm'),
      home('linuxbrew', '.linuxbrew', 'bin'),
      home('vscode', 'ws'),
      home('ubuntu', 'project'),
      users('Shared', 'data'),
      ['C:', 'Users', 'Public'].join('\\'),
      ['C:', 'Users', 'Default', 'AppData'].join('\\'),
      `"@${home('index')}"`,
      `import Hero from '@${home('components', 'Hero')}'`,
      `import list from '~${home('features', 'list')}'`,
      'GET ' + userPath('', 'api', 'v', 'users', 'someone', 'orders'),
      'see https://example.com' + userPath('', 'c', 'users', 'someone'),
      'the ' + userPath('', 'Home', 'index', 'page') + ' route'
    ],
    refused: [
      home('alice', 'project'),
      users('alice', 'Library'),
      '-I' + home('alice', 'include'),
      '-L' + users('alice', 'lib'),
      ['C:', 'Users', '\u00c9mile'].join('\\'),
      home('\u00e9mile'),
      users('\u674e'),
      home('\u674e', 'src'),
      ['c:', 'users', 'alice'].join('/')
    ]
  }, 'path under a user folder');
});

// Each added secret shape: a value that is refused and near misses that are not.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const SECRET_SHAPES = {
  'AWS access key id': {
    hit: ['AK' + 'IA' + 'ABCDEFGH12345678', 'AS' + 'IA' + 'ABCDEFGH12345678'],
    miss: ['AK' + 'IA' + 'IOSFODNN7' + 'EXAMPLE', 'AK' + 'IA' + 'ABCDEFGH1234', 'AK' + 'IA' + 'abcdefgh12345678', 'XAK' + 'IA' + 'ABCDEFGH12345678', 'AK' + 'IA' + 'ABCDEFGH12345678ABCD']
  },
  'JSON Web Token': {
    hit: [[b64({ alg: 'HS256', typ: 'JWT' }), b64({ sub: 'service', role: 'admin' }), 'c2lnbmF0dXJl' + 'a1B2'.repeat(5)].join('.')],
    miss: [b64({ alg: 'HS256', typ: 'JWT' }), b64({ alg: 'HS256', typ: 'JWT' }) + '.payload.signature', 'ey' + 'J.ey' + 'J.sig']
  },
  'workspace token': {
    hit: ['xox' + 'e-' + '1234567890-abc', 'xox' + 'o-' + '1234567890-abc'],
    miss: ['xox' + 'b-' + 'your-token-here', 'xox' + 'b-' + 'short', 'xox' + '-1234567890-abc']
  },
  'sk- key with a known infix': {
    hit: ['sk-' + 'proj-' + 'a1B2_c3-'.repeat(5), 'sk-' + 'or-v1-' + 'a1b2c3d4'.repeat(8)],
    miss: ['sk-' + 'proj-' + '...', 'sk-' + 'proj-' + 'YOUR_KEY_HERE', 'OPENAI_API_KEY=sk-' + 'proj-' + '<key>']
  },
  'bare sk- key': {
    hit: ['sk-' + 'a1B2c3D4'.repeat(6)],
    miss: ['sk-' + 'x'.repeat(40), 'sk-' + 'a1B2c3D4'.repeat(3), 'ta' + 'sk-' + 'a1B2c3D4'.repeat(6), 'sk-' + 'spinner-fading-circle-animation-delay-keyframes']
  },
  'sk_ or rk_ key': {
    hit: ['sk_' + 'live_' + 'a1B2c3D4'.repeat(3), 'rk_' + 'test_' + 'a1B2c3D4'.repeat(3)],
    miss: ['sk_' + 'live_' + '...', 'sk_' + 'live_' + 'YOUR_KEY', 'ta' + 'sk_' + 'live_' + 'a1B2c3D4'.repeat(3), 'sk_' + 'prod_' + 'a1B2c3D4'.repeat(3)]
  },
  'sk-ant- key': {
    hit: ['sk-' + 'ant-' + 'api03-a1B2c3D4e5'],
    miss: ['ta' + 'sk-' + 'ant-' + 'design-pro', 'sk-' + 'ant-' + 'xxxxxxxx', 'sk-' + 'ant-' + '...', 'sk-' + 'ant-' + 'your-key-here']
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
  'GitLab token': {
    hit: ['gl' + 'pat-' + 'a1B2c3D4e5F6g7H8i9J0'],
    miss: ['gl' + 'pat-' + 'short', 'gl' + 'pat-' + 'your-token-goes-here', 'gl' + 'pat-' + '...']
  },
  'Hugging Face token': {
    hit: ['h' + 'f_' + 'a1B2c3D4'.repeat(4) + 'ab'],
    miss: ['h' + 'f_' + 'hub_download_and_cache_the_model_files', 'h' + 'f_' + 'short', 'she' + 'lf_' + 'a1B2c3D4'.repeat(4)]
  },
  'npm token': {
    hit: ['np' + 'm_' + 'a1B2c3D4'.repeat(4) + 'a1B2'],
    miss: ['np' + 'm_' + 'config_registry_and_other_settings_of_a_long_name', 'np' + 'm_' + 'short']
  },
  'Slack webhook URL': {
    hit: ['https://hooks.sl' + 'ack.com/services/T' + 'A1B2C3D4' + '/B' + 'A1B2C3D4' + '/' + 'a1B2c3D4'.repeat(3)],
    miss: ['https://hooks.sl' + 'ack.com/services/T' + '00000000/B00000000/' + 'X'.repeat(24), 'https://hooks.sl' + 'ack.com/services/...']
  },
  'URL with a password, more forms': {
    hit: [
      'postgresql+psycopg2' + '://svc:' + 'Xk9pQ2wLm' + '@db.internal:5432/app',
      'postgresql+asyncpg' + '://svc:' + 'Xk9pQ2wLm' + '@db.internal:5432/app',
      'mssql+pyodbc' + '://svc:' + 'Xk9pQ2wLm' + '@db.internal/app',
      'https' + '://svc:' + 'Xk9pQ2wLm' + '@git.example.net/org/repo.git',
      'mysql' + '://root:' + 'Admin@123' + '@localhost/x',
      'postgres' + '://admin:' + 'SuperSecret2024!' + '@prod-db.internal/x',
      'ftp' + '://svc:' + 'Xk9pQ2wLm' + '@files.example.net/in',
      'sftp' + '://svc:' + 'Xk9pQ2wLm' + '@files.example.net',
      'smtp' + '://mailer:' + 'Xk9pQ2wLm' + '@smtp.example.net:587',
      'ldap' + '://cn=admin:' + 'Xk9pQ2wLm' + '@ldap.example.net',
      'clickhouse' + '://svc:' + 'Xk9pQ2wLm' + '@ch.example.net:9000/db',
      'FTP' + '://svc:' + 'Xk9pQ2wLm' + '@files.example.net'
    ],
    miss: [
      'https' + '://localhost:3000/@vite/client',
      'https' + '://registry.example.net:443/@scope/pkg',
      'https' + '://user:' + '${TOKEN}' + '@git.example.net/x.git',
      'https' + '://oauth2:' + '$CI_TOKEN' + '@git.example.net/x.git',
      'https' + '://user:' + 'password' + '@example.com/',
      'https' + '://USERNAME:' + 'TOKEN' + '@git.example.net/x.git',
      'postgresql+psycopg2' + '://user:' + 'password' + '@localhost/app',
      'mailto:someone@example.com see https' + '://example.com:8443/a',
      'ftp' + '://user:' + '${FTP_PASS}' + '@files.example.net',
      'smtp' + '://mailer:' + '<password>' + '@smtp.example.net',
      'sftp' + '://deploy:' + 'deploy' + '@files.example.net',
      'ldap' + '://ldap.example.net:389/dc=example@x',
      'ssh' + '://git@git.example.net:22/repo.git'
    ]
  },
  'database URL with a password': {
    hit: [
      'postgres' + '://app:' + 'Tr0ub4dor3' + '@db.internal:5432/app',
      'postgres' + '://app:' + 'Tr0$ub4dor3' + '@db/app',
      'postgres' + '://app:' + 'Tr0/ub<4>d{o}r3' + '@db/app',
      'POSTGRES' + '://app:' + 'Tr0ub4dor3' + '@db/app',
      'mongodb+srv' + '://svc:' + 'q9w8e7r6' + '@cluster0.example.net/x',
      'redis' + '://:' + 'q9w8e7r6' + '@cache:6379/0',
      'neo4j+s' + '://neo4j:' + 'q9w8e7r6' + '@graph.example.net'
    ],
    miss: [
      'postgres' + '://app:' + '${DB_PASS}' + '@db:5432/app',
      'postgres' + '://app:' + '$DB_PASS' + '@db:5432/app',
      'postgres' + '://app:' + '<password>' + '@db:5432/app',
      'postgres' + '://app:' + '{{ db_password }}'.replace(/ /g, '') + '@db:5432/app',
      'postgres' + '://app:' + '%s' + '@db:5432/app',
      'postgres' + '://user:' + 'password' + '@localhost/app',
      'postgres' + '://user:' + 'YOUR_PASSWORD' + '@localhost/app',
      'postgres' + '://postgres:' + '[YOUR-PASSWORD]' + '@db.example.net:5432/postgres',
      'postgres' + '://app:' + 'app' + '@localhost/app',
      'postgres' + '://postgres:' + 'postgres' + '@localhost:5432/test',
      'mysql' + '://root:' + 'MySecretPw' + '@127.0.0.1/db',
      'redis' + '://:' + 'xxxxxx' + '@cache:6379',
      'postgresql' + '://localhost:5432/app',
      'postgresql' + '://localhost:5432/app?user=app&contact=ops@example.net',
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
      assert.ok(out.err.includes(`${full(r,sha)} config.txt:1: secret shape: `), out.err);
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
    'session id': 'session_id=' + randomUUID(),
    'session link': 'https://claude.ai/code/' + 'session_' + '01ABCDEF',
    'secret shape': 'sk-' + 'ant-' + 'api03abcdef',
    'secret shape 2': 'gh' + 'p_' + 'a1'.repeat(18),
    'secret shape 3': 'github_' + 'pat_' + 'a1'.repeat(11),
    'secret shape 4': 'AI' + 'za' + 'b1C2d'.repeat(7),
    'secret shape 5': 'xox' + 'b-' + '1234567890-abc',
    'secret shape 6': '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----'
  };
  const r = repo();
  let from = r.base;
  for (const [label, text] of Object.entries(cases)) {
    const sha = commit(r, { 'config.txt': `value = ${text}\n` }, { message: `set ${label.replace(/\W/g, ' ')}` });
    const out = guard(r, { from });
    assert.equal(out.status, 1, `not refused: ${label}`);
    assert.ok(out.err.includes(`${full(r,sha)} config.txt:1: ${label.replace(/ \d$/, '')}: `), out.err);
    from = sha;
  }
});

test('a private pattern from the local file is refused; the pattern itself is never printed', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-patterns'), '# names of this deployment\r\n\r\nzebra[- ]?project\r\nquagga\n');
  const sha = commit(r, { 'plan.md': 'the plan\nship the ZebraProject next week\n' });
  const out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,sha)} plan.md:2: private pattern: ZebraProject`), out.err);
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
  assert.ok(out.err.includes(`${full(r,exact)} private path: ops/runbook.md`), out.err);

  const under = commit(r, { 'vault/a/b.txt': 'x\n' });
  out = guard(r, { from: exact });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,under)} private path: vault/a/b.txt`), out.err);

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
    assert.ok(out.err.includes(`${full(r,sha)} ${who} e-mail matches the local private-emails list: ${personal}`), out.err);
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
  assert.ok(out.err.includes(`${full(r,sha)} (commit message):3: session id: session ${id}`), out.err);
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
  assert.equal(guard(r, { extraEnv: { UNDERTOW_GUARD_ALLOW: sha.slice(0, 12) } }).status, 1, 'a short hash is not enough');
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
  assert.ok(out.err.includes(`${full(r,old)} old.md:1:`), out.err);

  // A commit that only the private remote has is new to the public one.
  writeFileSync(join(r.hooks, 'private-remotes'), `# the private mirror\n${PRIVATE_URL}\n`);
  const priv = commit(r, { 'p.md': `private: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/vault/main', priv]);
  out = guard(r, { from: ZERO });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,priv)} p.md:1:`), out.err);

  // The private remote itself is not checked.
  out = guard(r, { from: ZERO, remote: 'vault', url: PRIVATE_URL });
  assert.equal(out.status, 0, out.err);
  // A remote that is merely named like it, with another URL, is.
  const next = commit(r, { 'n.md': `next: ${winPath('/')}\n` });
  out = guard(r, { from: ZERO, remote: 'vault', url: 'https://example.invalid/elsewhere.git' });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,next)} n.md:1:`), out.err);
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
  assert.ok(out.err.includes(`${full(r,merge)} f.txt:2: path under a user folder`), out.err);
  assert.equal(out.err.split('\n').filter(l => l.includes('path under a user folder')).length, 1, 'side.md is not reported against the merge');

  // The side branch's own commit is in the pushed range and is reported as itself.
  const all = guard(r, { from: start });
  assert.ok(all.err.includes(`${full(r,git(r.dir, ['rev-parse', 'side']))} side.md:1:`), all.err);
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
  assert.ok(refused.stderr.includes(`${full(r,sha)} notes.md:1: path under a user folder`), refused.stderr);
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
  assert.ok(out.err.includes(`${full(r,upstream)} upstream.md:1: path under a user folder`), out.err);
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
    assert.ok(out.err.includes(`${full(r,inner)} i.md:1:`), out.err);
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
  assert.ok(out.err.includes(`${full(r,fetched)} u.md:1:`), out.err);
});

test('a rebased branch with a problem in its own commit is refused, naming only that commit', { skip }, () => {
  const { r, oldTip, upstream, url } = rebasedFeature();
  const own = commit(r, { 'notes.md': `see ${winPath('/')}\n` });
  const out = guard(r, { from: oldTip, url });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,own)} notes.md:1: path under a user folder`), out.err);
  assert.ok(!out.err.includes(full(r,upstream)), `the upstream commit is not named: ${out.err}`);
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
  assert.ok(out.err.includes(`${full(r,priv)} p.md:1:`), out.err);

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
  assert.ok(out.err.includes(`${full(r,bin)} art/ZebraProject-logo.bin (file path): private pattern: ZebraProject`), out.err);

  const text = commit(r, { 'zebra-project-notes.txt': 'one\ntwo\nthree\n' });
  out = guard(r, { from: bin });
  assert.equal(out.status, 1);
  assert.equal(out.err.split('\n').filter(l => l.includes('private pattern')).length, 1, `one hit for the path, not one per line: ${out.err}`);
  assert.ok(out.err.includes(`${full(r,text)} zebra-project-notes.txt (file path): private pattern: zebra-project`), out.err);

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
    assert.ok(out.err.includes(`${full(r,sha)} ${name} (binary file): path under a user folder: `), out.err);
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
  assert.ok(out.err.includes(`${full(r,merge)} merge.bin (binary file): path under a user folder`), out.err);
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
  assert.ok(out.err.includes(`tag v1 (tag message):3: session id: session ${id}`), out.err);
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

test('the remote is found by name: a push URL rewritten by pushInsteadOf still counts as the same remote', { skip }, () => {
  const r = repo();
  const bare = tempDir('remote');
  git(bare, ['init', '-q', '--bare']);
  // Fetch URL and push URL are spelled differently and git rewrites the push.
  git(r.dir, ['remote', 'add', 'origin', 'https://example.invalid/team/project.git']);
  git(r.dir, ['config', `url.${bare.replace(/\\/g, '/')}.pushInsteadOf`, 'https://example.invalid/team/project.git']);
  const pushUrl = git(r.dir, ['remote', 'get-url', '--push', 'origin']);
  assert.notEqual(pushUrl, git(r.dir, ['remote', 'get-url', 'origin']));

  const old = commit(r, { 'old.md': `long ago: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/origin/main', old]);
  commit(r, { 'new.md': 'clean\n' });
  const out = guard(r, { from: ZERO, url: pushUrl });
  assert.equal(out.status, 0, `what origin already has is not checked again: ${out.err}`);

  // And through git itself: the installed hook lets a clean new branch through.
  mkdirSync(join(r.dir, 'scripts'));
  for (const f of ['pre-push-guard.sh', 'install-hooks.sh']) copyFileSync(join(SCRIPTS, f), join(r.dir, 'scripts', f));
  commit(r, {}, { message: 'add the scripts' });
  assert.equal(spawnSync('sh', ['scripts/install-hooks.sh'], { cwd: r.dir, env: env() }).status, 0);
  const push = spawnSync('git', ['push', '-q', 'origin', 'HEAD:refs/heads/topic'], { cwd: r.dir, env: env(), encoding: 'utf8' });
  assert.equal(push.status, 0, push.stderr);

  // The same repository under a second remote, spelled as a file:// URL.
  const fileUrl = 'file://' + (bare.startsWith('/') ? '' : '/') + bare.replace(/\\/g, '/');
  git(r.dir, ['remote', 'add', 'same', fileUrl]);
  git(r.dir, ['fetch', '-q', 'same']);
  commit(r, { 'more.md': 'clean\n' });
  const again = spawnSync('git', ['push', '-q', 'same', 'HEAD:refs/heads/topic-two'], { cwd: r.dir, env: env(), encoding: 'utf8' });
  assert.equal(again.status, 0, again.stderr);
});

test('public-remotes: what a listed remote has counts as published for a push to any remote', { skip }, () => {
  const r = repo();
  git(r.dir, ['remote', 'add', 'origin', PUBLIC_URL]);            // the fork being pushed to
  git(r.dir, ['remote', 'add', 'upstream', OTHER_URL]);
  const old = commit(r, { 'old.md': `upstream history: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/upstream/main', old]);
  commit(r, { 'new.md': 'clean\n' });

  let out = guard(r, { from: ZERO });
  assert.equal(out.status, 1, 'by default only the remote being pushed to counts');

  writeFileSync(join(r.hooks, 'public-remotes'), `# the project everyone forks\r\n${OTHER_URL}\r\n`);
  out = guard(r, { from: ZERO });
  assert.equal(out.status, 0, out.err);
  assert.equal(guard(r).status, 0, 'an existing ref too');

  // A commit of my own on top is still checked.
  const own = commit(r, { 'mine.md': `mine: ${winPath('/')}\n` });
  out = guard(r, { from: ZERO });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,own)} mine.md:1:`), out.err);
  assert.ok(!out.err.includes('old.md'), out.err);
});

test('a very long single line is read in bounded time', { skip }, () => {
  const r = repo();
  const filler = 'var a=function(b){return b+1};'.repeat(35000);       // a little over 1 MB, no newline
  commit(r, { 'dist/app.min.js': filler });
  let started = Date.now();
  let out = guard(r);
  assert.equal(out.status, 0, out.err);
  assert.ok(Date.now() - started < 30000, `took ${Date.now() - started} ms`);

  const sha = commit(r, { 'dist/app.min.js': filler + `/* ${userPath('', 'home', 'someone', 'x')} */` + filler });
  started = Date.now();
  out = guard(r, { from: git(r.dir, ['rev-parse', 'HEAD~1']) });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,sha)} dist/app.min.js:1: path under a user folder`), out.err);
  assert.ok(Date.now() - started < 30000, `took ${Date.now() - started} ms`);
});

test('a signal removes the temporary files', { skip: skip || (process.platform === 'win32' ? 'no POSIX signals' : false) }, async () => {
  const { spawn } = await import('node:child_process');
  const r = repo();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const child = spawn('sh', [GUARD, 'origin', PUBLIC_URL], { cwd: r.dir, env: env(), stdio: ['pipe', 'ignore', 'ignore'] });
    await new Promise(res => setTimeout(res, 500));                    // it is now waiting for the list of refs
    assert.equal(readdirSync(SCRATCH).length, 1, 'the temporary directory exists while it runs');
    child.kill(signal);
    child.stdin.end();
    const code = await new Promise(res => child.on('close', res));
    assert.notEqual(code, 0, signal);
    assert.deepEqual(readdirSync(SCRATCH), [], signal);
  }
});

test('the reader\'s git configuration does not change what is read', { skip }, () => {
  // log.showRoot=false: the content of a root commit is still read.
  const dir = tempDir('rootrepo');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  const r = { dir, hooks: join(dir, '.git', 'hooks') };
  mkdirSync(r.hooks, { recursive: true });
  const root = commit(r, { 'notes.md': `see ${winPath('/')}\n` }, { message: 'first' });
  for (const [key, value] of [['log.showRoot', 'false'], ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['diff.renames', 'copies'], ['log.showSignature', 'true'], ['format.pretty', 'oneline'], ['core.quotePath', 'true'], ['diff.external', 'false']]) {
    git(dir, ['config', key, value]);
  }
  const out = guard(r, { from: ZERO, to: root });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,root)} notes.md:1: path under a user folder`), out.err);
});

test('log.showSignature: what git prints ahead of a commit with a signature does not shift the e-mail check', { skip }, () => {
  const r = repo();
  const personal = ['Someone', 'mail.example.org'].join('@');
  writeFileSync(join(r.hooks, 'private-emails'), '@mail\\.example\\.org$\n');
  commit(r, { 'a.txt': 'fine\n' }, { extraEnv: { GIT_COMMITTER_EMAIL: personal } });

  // The same commit with a signature header. No key is involved: the header is
  // plain text, and a stand-in verifier prints what a real one would.
  const raw = spawnSync('git', ['cat-file', 'commit', 'HEAD'], { cwd: r.dir, env: env(), encoding: 'utf8' }).stdout;
  const sig = ['gpgsig -----BEGIN PGP SIGNATURE-----', ' ', ' c3RhbmQtaW4=', ' -----END PGP SIGNATURE-----'].join('\n');
  const obj = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
    cwd: r.dir, env: env(), encoding: 'utf8', input: raw.replace('\n\n', `\n${sig}\n\n`)
  });
  assert.equal(obj.status, 0, obj.stderr);
  const sha = obj.stdout.trim();
  git(r.dir, ['update-ref', 'HEAD', sha]);
  const verifier = join(tempDir('verifier'), 'verify.sh');
  writeFileSync(verifier, [
    '#!/bin/sh',
    "echo 'stand-in: signature line one' >&2",
    "echo 'stand-in: signature line two' >&2",
    "echo '[GNUPG:] GOODSIG 0000000000000000 Stand In'",
    ''
  ].join('\n'), { mode: 0o755 });
  git(r.dir, ['config', 'gpg.program', verifier.replace(/\\/g, '/')]);
  git(r.dir, ['config', 'log.showSignature', 'true']);
  const plain = git(r.dir, ['log', '-1', '--format=%ae']);
  assert.ok(plain.split('\n').length > 1, `with the setting on, git prints signature lines ahead of the fields: ${plain}`);

  const out = guard(r);
  assert.equal(out.status, 1, out.err);
  assert.ok(out.err.includes(`${full(r,sha)} committer e-mail matches the local private-emails list: ${personal}`), out.err);
  assert.ok(!out.err.includes('author e-mail'), out.err);
});

test('binary files are searched for secrets and private patterns, not for ids', { skip }, () => {
  const r = repo();
  const png = (text) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from(text), Buffer.from([0, 0, 0, 0])]);
  const withId = commit(r, { 'logo.png': png(`xmp.did:${randomUUID()} session_id=${randomUUID()} https://claude.ai/code/` + 'session_' + '01ABCDEF') });
  let out = guard(r);
  assert.equal(out.status, 0, out.err);

  const sha = commit(r, { 'logo.png': png('key=' + 'gh' + 'p_' + 'a1'.repeat(18)) });
  out = guard(r, { from: withId });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,sha)} logo.png (binary file): secret shape: `), out.err);
});

test('a pure rename is judged on its new path, not on the content it carries along', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-patterns'), 'zebra[- ]?project\n');
  const old = commit(r, { 'docs/old name.md': `published long ago: ${winPath('/')}\n${randomUUID()}\n`, 'art/logo.bin': Buffer.concat([Buffer.from([0, 1]), Buffer.from(userPath('', 'home', 'someone', 'x'))]) });
  git(r.dir, ['mv', 'docs/old name.md', 'docs/new-name.md']);
  git(r.dir, ['mv', 'art/logo.bin', 'art/mark.bin']);
  const moved = commit(r, { 'other.bin': Buffer.from([0, 1, 2]) }, { message: 'move two files' });
  let out = guard(r, { from: old });
  assert.equal(out.status, 0, out.err);

  // A rename that also edits the file is read like any change; a new name is searched.
  git(r.dir, ['mv', 'docs/new-name.md', 'docs/zebra-project.md']);
  const named = commit(r, {}, { message: 'rename again' });
  out = guard(r, { from: moved });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,named)} docs/zebra-project.md (file path): private pattern: zebra-project`), out.err);
  assert.equal(out.err.split('\n').filter(l => l.includes(full(r,named))).length, 1, out.err);
});

test('the names of pushed branches and tags are matched against the private patterns', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-patterns'), 'zebra[- ]?project\n');
  commit(r, { 'a.txt': 'fine\n' });
  let out = guard(r, { ref: 'refs/heads/feature/ZebraProject-login' });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes('refs/heads/feature/ZebraProject-login (ref name): private pattern: ZebraProject'), out.err);
  out = guard(r, { from: ZERO, ref: 'refs/tags/zebra-project-1.0' });
  assert.equal(out.status, 1);
  assert.equal(guard(r, { ref: 'refs/heads/feature/login' }).status, 0);

  // Deleting such a branch publishes nothing.
  const del = spawnSync('sh', [GUARD, 'origin', PUBLIC_URL], { cwd: r.dir, env: env(), encoding: 'utf8', input: `(delete) ${ZERO} refs/heads/zebra-project ${r.base}\n` });
  assert.equal(del.status, 0, del.stderr);
});

test('a hit in a file whose name holds a space is reported with its line number', { skip }, () => {
  const r = repo();
  const sha = commit(r, { 'my notes.md': `one\nsee ${winPath('/')}\n` });
  const out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${full(r,sha)} my notes.md:2: path under a user folder`), out.err);
});

const home = (...p) => userPath('', 'home', ...p);
const users = (...p) => userPath('', 'Users', ...p);

test('user folder: paths behind @, escapes, keys, cd and prefixed home trees are refused; aliases and service accounts pass', { skip }, () => {
  eachWay('app.txt', {
    passes: [
      `import Hero from "@${home('components', 'Hero')}"`,
      'HOME=' + home('runner'),
      'cd ' + home('node'),
      `"homepage": "${home('index')}"`,
      'the ' + home('dashboard') + ' and ' + home('settings') + ' routes',
      home('appuser', 'app'),
      home('jovyan', 'work'),
      home('airflow', 'dags'),
      home('pptruser', 'Downloads'),
      home('azureuser', 'x'),
      '/var' + home('nonroot', 'x'),
      ['C:', 'Users', 'ContainerAdministrator', 'x'].join('\\'),
      ['C:', 'Users', 'ContainerUser'].join('\\')
    ],
    refused: [
      'curl -d @' + home('alice', 'payload.json') + ' https://api.example.com',
      'curl -F "file=@' + users('alice', 'Downloads', 'report.pdf') + '" https://api.example.com',
      'javac @' + home('alice', 'build', 'args.txt'),
      'user@' + home('alice', 'x'),
      '"@' + users('alice', 'secret') + '"',
      '"@' + userPath('', 'c', 'Users', 'alice') + '"',
      `"output": "Compiling\\n${home('alice', 'proj', 'src', 'a.c')}:3: warning"`,
      `"x\\t${users('alice', 'proj', 'a.c')}"`,
      'HOME=' + home('alice'),
      `"homedir": "${users('alice')}"`,
      'cd ' + home('alice') + '/',
      '/nfs' + home('alice', 'x'),
      '/var' + home('alice', 'x'),
      '/export' + home('alice', 'x'),
      '..' + home('alice', 'x'),
      users('Alice Smith', 'Documents', 'x'),
      home('alice', '%s'),
      home('alice', '<project>')
    ]
  }, 'path under a user folder');
});

test('session ids are refused; any other UUID-shaped id passes unless the local patterns list the shape', { skip }, () => {
  const id = () => randomUUID();
  eachWay('app.txt', {
    passes: [
      `Project("{${id().toUpperCase()}}") = "App", "App.csproj", "{${id().toUpperCase()}}"`,
      'const BASE_SERVICE = "' + id() + '";',
      'id: ' + id(),
      'session_id=00000000-0000-4000-8000-00000000000a',
      'transcript 00000000-0000-4000-8000-00000000000b.jsonl'
    ],
    refused: [
      '"session_id": "' + id() + '"',
      'sessionId=' + id(),
      'session-id: ' + id(),
      'SESSION_ID=' + id().toUpperCase(),
      'resumed session ' + id(),
      'projects/app/' + id() + '.jsonl'
    ]
  }, 'session id');

  const r = repo();
  const sha = commit(r, { 'app.txt': 'id: ' + id() + '\n' });
  assert.equal(guard(r).status, 0);
  writeFileSync(join(r.hooks, 'private-patterns'), '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n');
  const out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${sha} app.txt:1: private pattern: `), out.err);
});

test('guard-allow exempts matching lines from the built-in rules only', { skip }, () => {
  const r = repo();
  writeFileSync(join(r.hooks, 'private-patterns'), 'zebra[- ]?project\n');
  const fixture = commit(r, { 'test/fixture.txt': `expected: ${home('alice', 'proj')}\nother: ${home('bob', 'proj')}\n` });
  let out = guard(r);
  assert.equal(out.status, 1);
  assert.equal(out.err.split('\n').filter(l => l.includes('path under a user folder')).length, 2, out.err);

  // One line is allowed (the file starts with a byte-order mark and a comment); the other is still refused.
  writeFileSync(join(r.hooks, 'guard-allow'), '﻿# the fixture of the path test\r\n^expected: ' + home('alice', '') + '\r\n');
  out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${fixture} test/fixture.txt:2: path under a user folder`), out.err);
  assert.ok(!out.err.includes('test/fixture.txt:1:'), out.err);

  writeFileSync(join(r.hooks, 'guard-allow'), '^(expected|other): ' + home('') + '\n');
  out = guard(r);
  assert.equal(out.status, 0, out.err);

  // A private pattern on an allowed line is still refused, and only that.
  const named = commit(r, { 'test/fixture.txt': `expected: ${home('alice', 'ZebraProject')}\n` });
  out = guard(r, { from: fixture });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${named} test/fixture.txt:1: private pattern: ZebraProject`), out.err);
  assert.ok(!out.err.includes('path under a user folder'), out.err);

  // A broken allow list refuses the push.
  writeFileSync(join(r.hooks, 'guard-allow'), 'broken(\n');
  out = guard(r, { from: fixture });
  assert.equal(out.status, 1);
  assert.match(out.err, /guard-allow/);
});

test('a remote whose URL was changed: its old tracking refs excuse nothing when it has no such branch', { skip }, () => {
  const r = repo();
  git(r.dir, ['remote', 'add', 'origin', PUBLIC_URL]);
  const old = commit(r, { 'old.md': `internal history: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/origin/main', old]);
  commit(r, { 'new.md': 'clean\n' });

  // The remote says it has no main, yet this clone has a tracking ref for origin/main.
  let out = guard(r, { from: ZERO, ref: 'refs/heads/main' });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${old} old.md:1:`), out.err);
  assert.match(out.err, /tracking refs of origin are not trusted/);

  // A branch the clone has no tracking ref for is new in the ordinary way.
  out = guard(r, { from: ZERO, ref: 'refs/heads/topic' });
  assert.equal(out.status, 0, out.err);
  // And so is an update of a branch the remote does have.
  assert.equal(guard(r, { from: old, ref: 'refs/heads/main' }).status, 0);

  // A remote listed as public keeps counting.
  writeFileSync(join(r.hooks, 'public-remotes'), `${PUBLIC_URL}\n`);
  out = guard(r, { from: ZERO, ref: 'refs/heads/main' });
  assert.equal(out.status, 0, out.err);
});

test('replacement refs and grafts do not hide a pushed commit', { skip }, () => {
  const r = repo();
  const dirty = commit(r, { 'notes.md': `see ${winPath('/')}\n` });
  const clean = git(r.dir, ['commit-tree', `${r.base}^{tree}`, '-p', r.base, '-m', 'a clean stand-in']);
  git(r.dir, ['replace', dirty, clean]);
  assert.equal(git(r.dir, ['log', '-1', '--format=%s', dirty]), 'a clean stand-in', 'git itself now shows the stand-in');
  let out = guard(r, { to: dirty });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${dirty} notes.md:1: path under a user folder`), out.err);

  // Without the replacement, a clean commit passes; with a grafts file nothing does.
  git(r.dir, ['replace', '-d', dirty]);
  git(r.dir, ['reset', '-q', '--hard', r.base]);
  commit(r, { 'a.txt': 'fine\n' });
  assert.equal(guard(r).status, 0);
  mkdirSync(join(r.dir, '.git', 'info'), { recursive: true });
  writeFileSync(join(r.dir, '.git', 'info', 'grafts'), `${git(r.dir, ['rev-parse', 'HEAD'])}\n`);
  out = guard(r);
  assert.equal(out.status, 1);
  assert.match(out.err, /grafts file/);
});

test('a remote whose name starts with the name of the pushed remote excuses nothing', { skip }, () => {
  const r = repo();
  git(r.dir, ['remote', 'add', 'origin', PUBLIC_URL]);
  git(r.dir, ['config', 'remote.origin/priv.url', PRIVATE_URL]);
  git(r.dir, ['config', 'remote.origin/priv.fetch', '+refs/heads/*:refs/remotes/origin/priv/*']);
  const inner = commit(r, { 'i.md': `internal: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/origin/priv/main', inner]);
  commit(r, { 'new.md': 'clean\n' });
  let out = guard(r, { from: ZERO });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${inner} i.md:1:`), out.err);

  // The same commit on a tracking ref of origin itself is published there.
  git(r.dir, ['update-ref', 'refs/remotes/origin/main', inner]);
  out = guard(r, { from: ZERO });
  assert.equal(out.status, 0, out.err);
});

test('many hits: the first twenty of a check are listed, the rest counted, in bounded time', { skip }, () => {
  const r = repo();
  const lines = [];
  for (let i = 0; i < 3000; i++) lines.push(`entry ${i}: ${home('alice', 'data', String(i))}`);
  const sha = commit(r, { 'list.txt': lines.join('\n') + '\n', 'few.txt': `one ${home('carol', 'x')}\n` });
  const started = Date.now();
  const out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(Date.now() - started < 30000, `took ${Date.now() - started} ms`);
  const listed = out.err.split('\n').filter(l => l.includes(': path under a user folder: '));
  assert.equal(listed.length, 20, out.err);
  assert.ok(out.err.includes(`${sha} list.txt:1: path under a user folder`), out.err);
  assert.ok(out.err.includes('... and 2981 more: path under a user folder'), out.err);

  // Twenty or fewer are all listed, with no count.
  const other = repo();
  commit(other, { 'list.txt': lines.slice(0, 20).join('\n') + '\n' });
  const small = guard(other);
  assert.equal(small.err.split('\n').filter(l => l.includes(': path under a user folder: ')).length, 20, small.err);
  assert.ok(!small.err.includes('more:'), small.err);
});

test('a local list saved with a byte-order mark still works; one saved as UTF-16 refuses the push by name', { skip }, () => {
  const personal = ['Someone', 'mail.example.org'].join('@');
  const r = repo();
  writeFileSync(join(r.hooks, 'private-emails'), '﻿@mail\\.example\\.org$\r\n');
  writeFileSync(join(r.hooks, 'private-patterns'), '﻿zebra[- ]?project\n');
  const mail = commit(r, { 'a.txt': 'fine\n' }, { extraEnv: { GIT_COMMITTER_EMAIL: personal } });
  let out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${mail} committer e-mail matches the local private-emails list: ${personal}`), out.err);
  const named = commit(r, { 'b.txt': 'the ZebraProject\n' });
  out = guard(r, { from: mail });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${named} b.txt:1: private pattern: ZebraProject`), out.err);

  // Without the mark the same lists behave the same; a clean commit passes with both.
  const clean = commit(r, { 'c.txt': 'fine\n' });
  assert.equal(guard(r, { from: named }).status, 0);

  writeFileSync(join(r.hooks, 'private-patterns'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('zebra-project\r\n', 'utf16le')]));
  out = guard(r, { from: named });
  assert.equal(out.status, 1);
  assert.match(out.err, /private-patterns holds NUL bytes .*save it as UTF-8/);
  assert.ok(clean);
});

test('an address in a message trailer is checked against private-emails', { skip }, () => {
  const personal = ['Someone', 'mail.example.org'].join('@');
  const r = repo();
  writeFileSync(join(r.hooks, 'private-emails'), '@mail\\.example\\.org$\n');
  const sha = commit(r, { 'a.txt': 'fine\n' }, { message: `Fix the thing\n\nSigned-off-by: Someone <${personal}>` });
  let out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${sha} (commit message):3 trailer e-mail matches the local private-emails list: ${personal}`), out.err);

  commit(r, { 'b.txt': 'fine\n' }, { message: `Fix another\n\nSigned-off-by: Tester <${NOREPLY}>\nCo-authored-by: Other <other@corp.example.com>` });
  out = guard(r, { from: sha });
  assert.equal(out.status, 0, out.err);
});

test('an output encoding setting does not refuse or hide anything; a delete passes with a broken pattern file', { skip }, () => {
  const r = repo();
  git(r.dir, ['config', 'i18n.logOutputEncoding', 'UTF-16']);
  const clean = commit(r, { 'a.txt': 'fine\n' }, { message: 'a clean change' });
  let out = guard(r);
  assert.equal(out.status, 0, out.err);
  const sha = commit(r, { 'b.txt': 'fine\n' }, { message: `see ${winPath('/')}` });
  out = guard(r, { from: clean });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${sha} (commit message):1: path under a user folder`), out.err);

  writeFileSync(join(r.hooks, 'private-patterns'), 'broken(\n');
  const del = spawnSync('sh', [GUARD, 'origin', PUBLIC_URL], { cwd: r.dir, env: env(), encoding: 'utf8', input: `(delete) ${ZERO} refs/heads/gone ${r.base}\n` });
  assert.equal(del.status, 0, del.stderr);
  assert.equal(guard(r, { from: clean }).status, 1, 'anything else is refused with a broken pattern file');
});

test('a leftover temporary directory of an earlier run does not refuse the push', { skip }, () => {
  const r = repo();
  commit(r, { 'a.txt': 'fine\n' });
  const leftovers = [];
  for (let pid = 1; pid <= 3; pid++) leftovers.push(join(SCRATCH, `undertow-push-guard.${pid}`));
  for (const d of leftovers) mkdirSync(d);
  try {
    const out = guard(r);
    assert.equal(out.status, 0, out.err);
    assert.equal(readdirSync(SCRATCH).length, leftovers.length, 'its own directory is removed, the others are left alone');
  } finally {
    for (const d of leftovers) rmSync(d, { recursive: true, force: true });
  }
});

test('a pre-push hook that was there before is run after the guard, with the same arguments and input', { skip }, () => {
  const r = repo();
  const seen = join(r.hooks, 'earlier.seen').replace(/\\/g, '/');
  writeFileSync(join(r.hooks, 'pre-push.before-guard'), [
    '#!/bin/sh',
    `{ printf '%s|%s\\n' "$1" "$2"; cat; } > "${seen}"`,
    'exit "${EARLIER_STATUS:-0}"',
    ''
  ].join('\n'), { mode: 0o755 });
  const tip = commit(r, { 'a.txt': 'fine\n' });
  const input = `refs/heads/work ${tip} refs/heads/work ${r.base}\n`;

  let out = guard(r);
  assert.equal(out.status, 0, out.err);
  assert.equal(readFileSync(seen, 'utf8'), `origin|${PUBLIC_URL}\n${input}`);

  // When the earlier hook fails, the push fails with its status.
  out = guard(r, { extraEnv: { EARLIER_STATUS: '3' } });
  assert.equal(out.status, 3);
  assert.match(out.err, /earlier pre-push hook .* failed/);

  // It also runs for a push the guard does not check, and for a delete.
  rmSync(seen);
  writeFileSync(join(r.hooks, 'private-remotes'), `${PRIVATE_URL}\n`);
  assert.equal(guard(r, { remote: 'vault', url: PRIVATE_URL }).status, 0);
  assert.equal(readFileSync(seen, 'utf8'), `vault|${PRIVATE_URL}\n${input}`);

  // A push the guard refuses never reaches it.
  rmSync(seen);
  commit(r, { 'notes.md': `see ${winPath('/')}\n` });
  out = guard(r);
  assert.equal(out.status, 1);
  assert.ok(!existsSync(seen), 'the earlier hook did not run');
});

test('install-hooks.sh chains an earlier hook and refuses to overwrite a kept one', { skip }, () => {
  const r = repo();
  mkdirSync(join(r.dir, 'scripts'));
  for (const f of ['pre-push-guard.sh', 'install-hooks.sh']) copyFileSync(join(SCRIPTS, f), join(r.dir, 'scripts', f));
  commit(r, {}, { message: 'add the scripts' });
  const seen = join(r.hooks, 'earlier.seen').replace(/\\/g, '/');
  writeFileSync(join(r.hooks, 'pre-push'), `#!/bin/sh\ncat > "${seen}"\n`, { mode: 0o755 });
  assert.equal(spawnSync('sh', ['scripts/install-hooks.sh'], { cwd: r.dir, env: env() }).status, 0);

  const bare = tempDir('remote');
  git(bare, ['init', '-q', '--bare']);
  git(r.dir, ['remote', 'add', 'origin', bare]);
  const push = spawnSync('git', ['push', '-q', 'origin', 'HEAD:refs/heads/work'], { cwd: r.dir, env: env(), encoding: 'utf8' });
  assert.equal(push.status, 0, push.stderr);
  assert.match(readFileSync(seen, 'utf8'), /^HEAD [0-9a-f]{40} refs\/heads\/work 0{40}\n$/);

  // A kept hook that is not executable is not run, and the guard says so.
  rmSync(join(r.hooks, 'pre-push.before-guard'));
  writeFileSync(join(r.hooks, 'pre-push.before-guard'), 'exit 7\n', { mode: 0o644 });
  const direct = guard(r);
  assert.equal(direct.status, 0, direct.err);
  assert.match(direct.err, /earlier pre-push hook .* was ignored because it is not executable/);

  // A second foreign hook cannot silently replace the one that was kept.
  writeFileSync(join(r.hooks, 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const again = spawnSync('sh', ['scripts/install-hooks.sh'], { cwd: r.dir, env: env(), encoding: 'utf8' });
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already exists/);
});

test('a guard-allow line that matches an empty line refuses the push and is named', { skip }, () => {
  const r = repo();
  commit(r, { 'a.txt': `see ${home('alice', 'x')}\n` });
  for (const line of ['x*', 'zebra|', '.*', '^']) {
    writeFileSync(join(r.hooks, 'guard-allow'), `# allowed\n^fine$\n${line}\n`);
    const out = guard(r);
    assert.equal(out.status, 1, line);
    // BSD grep (macOS) refuses 'zebra|' as an expression: still refused, for that reason.
    assert.ok(out.err.includes(`the line '${line}' of `), out.err);
    assert.match(out.err, line === 'zebra|' ? /matches an empty line|not a valid extended regular expression/ : /matches an empty line/);
    assert.ok(!out.err.includes('path under a user folder'), 'it stops before searching');
  }
  // A line that needs at least one character keeps working.
  writeFileSync(join(r.hooks, 'guard-allow'), 'zebra|alice\n');
  assert.equal(guard(r).status, 0);
});

test('a tag that names a blob or a tree is read through the same rules', { skip }, () => {
  const r = repo();
  const dirty = `notes: ${home('alice', 'x')}\n`;
  const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: r.dir, env: env(), encoding: 'utf8', input: dirty }).stdout.trim();
  const cleanBlob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: r.dir, env: env(), encoding: 'utf8', input: 'fine\n' }).stdout.trim();
  const tree = spawnSync('git', ['mktree'], { cwd: r.dir, env: env(), encoding: 'utf8', input: `100644 blob ${cleanBlob}\tok.txt\n100644 blob ${blob}\tdeep.txt\n` }).stdout.trim();
  const cleanTree = spawnSync('git', ['mktree'], { cwd: r.dir, env: env(), encoding: 'utf8', input: `100644 blob ${cleanBlob}\tok.txt\n` }).stdout.trim();
  git(r.dir, ['tag', 'light-blob', blob]);
  git(r.dir, ['tag', '-a', 'annotated-blob', '-m', 'a blob', blob]);
  git(r.dir, ['tag', 'light-tree', tree]);
  git(r.dir, ['tag', '-a', 'annotated-tree', '-m', 'a tree', tree]);
  for (const name of ['light-blob', 'annotated-blob']) {
    const out = guard(r, { from: ZERO, to: git(r.dir, ['rev-parse', `refs/tags/${name}`]), ref: `refs/tags/${name}` });
    assert.equal(out.status, 1, name);
    assert.ok(out.err.includes(`refs/tags/${name} (pushed blob): path under a user folder`), out.err);
  }
  for (const name of ['light-tree', 'annotated-tree']) {
    const out = guard(r, { from: ZERO, to: git(r.dir, ['rev-parse', `refs/tags/${name}`]), ref: `refs/tags/${name}` });
    assert.equal(out.status, 1, name);
    assert.ok(out.err.includes(`refs/tags/${name} deep.txt (pushed tree): path under a user folder`), out.err);
  }
  // Clean ones pass; the paths in a tree are matched against the private patterns.
  git(r.dir, ['tag', 'clean-blob', cleanBlob]);
  git(r.dir, ['tag', 'clean-tree', cleanTree]);
  assert.equal(guard(r, { from: ZERO, to: cleanBlob, ref: 'refs/tags/clean-blob' }).status, 0);
  assert.equal(guard(r, { from: ZERO, to: cleanTree, ref: 'refs/tags/clean-tree' }).status, 0);
  writeFileSync(join(r.hooks, 'private-patterns'), '^ok\\.txt$\n');
  const named = guard(r, { from: ZERO, to: cleanTree, ref: 'refs/tags/clean-tree' });
  assert.equal(named.status, 1);
  assert.ok(named.err.includes('refs/tags/clean-tree ok.txt (file path): private pattern: ok.txt'), named.err);
});

test('a branch the remote no longer has: the refusal says to fetch with --prune', { skip }, () => {
  const r = repo();
  git(r.dir, ['remote', 'add', 'origin', PUBLIC_URL]);
  const old = commit(r, { 'old.md': `published: ${winPath('/')}\n` });
  git(r.dir, ['update-ref', 'refs/remotes/origin/feature', old]);
  commit(r, { 'new.md': 'clean\n' });
  const out = guard(r, { from: ZERO, ref: 'refs/heads/feature' });
  assert.equal(out.status, 1);
  assert.ok(out.err.includes(`${old} old.md:1:`), out.err);
  assert.match(out.err, /if these commits are already on origin, run git fetch --prune origin and push again/);

  // An ordinary refusal does not carry that line.
  const plain = guard(r, { from: ZERO, ref: 'refs/heads/topic' });
  assert.ok(!plain.err.includes('fetch --prune'), plain.err);
});

test('a home key is a whole key: longer names ending in home pass', { skip }, () => {
  eachWay('app.txt', {
    passes: [
      `userHome: "${home('feed')}"`,
      `welcomeHome = "${home('start')}"`,
      `const myhome_dir = '${home('overview')}'`
    ],
    refused: [
      `HOME=${home('alice')}`,
      `"Home": "${home('alice')}"`,
      `home_dir = '${home('alice')}'`,
      `export HOME=${users('alice')}`,
      `USER_HOME=${home('alice')}`,
      `JAVA_HOME=${home('alice')}`,
      `-Duser.home=${home('alice')}`,
      `--home=${home('alice')}`
    ]
  }, 'path under a user folder');
});

test('every address on a trailer line is checked, bracketed or bare', { skip }, () => {
  const personal = ['someone', 'mail.example.org'].join('@');
  const r = repo();
  writeFileSync(join(r.hooks, 'private-emails'), '@mail\\.example\\.org$\n');
  let from = r.base;
  for (const trailer of [
    `Cc: ${personal}`,
    `Co-authored-by: Other <other@corp.example.com>, Someone <${personal}>`,
    `Reported-by: other@corp.example.com ${personal}`
  ]) {
    const sha = commit(r, { 'a.txt': trailer }, { message: `Fix it\n\n${trailer}` });
    const out = guard(r, { from });
    assert.equal(out.status, 1, trailer);
    assert.ok(out.err.includes(`${sha} (commit message):3 trailer e-mail matches the local private-emails list: ${personal}`), out.err);
    from = sha;
  }
});
