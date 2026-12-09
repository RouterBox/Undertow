# Push guard

A `pre-push` hook that reads what you are about to publish and refuses the push when it finds something that belongs to one machine or one deployment rather than to the project. It is a tracked script, `scripts/pre-push-guard.sh`, that every clone can install.

## Install

```bash
sh scripts/install-hooks.sh
```

This copies the script to `<git dir>/hooks/pre-push`. Linked worktrees share that hooks folder, so one install covers them all. Run it again after the script changes: the installed hook is a copy, so it does not depend on which branch is checked out, and a branch cannot change the guard that checks it.

A `pre-push` hook that was already there (Git LFS installs one) is moved to `pre-push.before-guard` and stays in use: when the guard has nothing against a push, it runs that hook with the same arguments and the same input, and the push fails if that hook fails. A push the guard refuses never reaches it. If the kept hook is not executable, the guard says so on every push and goes on without it, as git does for a hook that is not executable. If both a foreign `pre-push` and a `pre-push.before-guard` exist, the installer stops and asks you to merge them by hand.

It needs git, a POSIX shell, `grep`, `sed`, `awk`, `sort`, `tr`, `cat`, `mkdir` and `rm` (Git Bash on Windows has them).

While it runs it keeps the text it is checking in a directory of its own under `$TMPDIR` (or `/tmp`), readable only by you, named with the process id and a random number. The directory is removed when the script ends, also when it is interrupted (HUP, INT, TERM). A directory left behind by a killed run does not stop later runs.

The tracked script holds only generic shapes. It names no person, organisation, project or host; anything of that kind belongs in the [local files](#local-files) of your own clone.

Your own git configuration does not change what it reads: signature display, `log.showRoot`, diff drivers, external diff and textconv, colours, prefixes, rename detection and the log output encoding are all set explicitly. Replacement refs (`git replace`) are switched off, so the commit that is read is the commit that is pushed. A repository with a grafts file (`<git dir>/info/grafts`) is refused. A shallow clone is checked as far as its history goes, which is also all it can push.

## What it checks

For every ref being pushed, the guard looks at the commits the remote does not have yet (see [Which commits are checked](#which-commits-are-checked)). In those commits it reads:

- the **added lines** of the diff;
- the **commit message**;
- the **path** of every file the commit adds or changes, binary files included;
- the **whole new content of files git does not diff as text**: binary files, UTF-16 text, and files with the `-diff` attribute. NUL bytes are dropped first, so UTF-16 text reads as text. These files are searched for user-folder paths, secret shapes and private patterns, not for session ids or session links, because image and document formats carry ids of their own;
- the **author and committer e-mail**, and every address on a **trailer** line of the message (`Signed-off-by: Name <address>`, `Cc: address`, and the like; bracketed or bare, several per line), only against the local `private-emails` file.

A file that was only renamed, with its content unchanged, is not read again: only its new path is searched.

When the pushed ref is an **annotated tag**, it also reads the tag's message and the tagger's e-mail. A ref (usually a tag) that names a **blob or a tree** instead of a commit publishes that content with no commit around it: a blob is searched whole, and a tree by the path and whole content of every file in it, through all the rules. The **name of every pushed branch and tag** is matched against the local `private-patterns` file.

The push is refused when any of these appear:

| Check | Refused | Not refused |
|---|---|---|
| Path under a user folder | see [User folders](#user-folders) | routes, service accounts, shared folders and placeholders, listed there |
| Session id | see [Session ids](#session-ids) | every other UUID-shaped id; ids inside binary files |
| Session link | a link to a web session, as the Claude Code CLI writes it | the same inside binary files |
| Secret shape | see [Secret shapes](#secret-shapes) | bare prefixes and placeholders, listed there |
| Private path | a path listed in the local `private-paths` file | a commit that only deletes that path |
| Private pattern | a match for a pattern in the local `private-patterns` file | |
| Private e-mail | an author, committer, tagger or trailer e-mail that matches a pattern in the local `private-emails` file | every address, when that file does not exist |

On a hit it prints where it is, the kind of hit and the matched text, then exits non-zero so git stops the push. Where it is: the commit's **full hash** and one of the file and line number, `(commit message)` and the line, the file and `(file path)`, or the file and `(binary file)`; for a tag, `tag <name> (tag message)` and the line; for a ref, its name and `(ref name)`. Each check lists its first 20 hits and counts the rest (`... and 2981 more`).

### User folders

A folder name is made of letters, digits, `_`, `.` and `-`, and may hold characters outside ASCII.

Refused:

- behind a drive (`X:`, `/x/` or `/mnt/x/`), with either slash and in any letter case: `X:\Users\<name>` and the same with `home`;
- without a drive, spelled as macOS and Linux spell them and with something under the folder: `/Users/<name>/<more>` and `/home/<name>/<more>`, where `<more>` may also start with `%`, `<`, `$`, `{`, `~` or `*`. The home tree may sit under `/nfs`, `/var`, `/export` or `/net`, or behind `..` (`../home/<name>/<more>`);
- a name with a character outside ASCII, even with nothing under it; and a `/Users` name with a space in it, up to the space (`/Users/<first> <last>/`);
- with nothing under it, when it is the value of a key named exactly `home`, `homedir` or `home_dir` in any letter case, alone or after `_`, `.` or `-` (`USER_HOME`, `user.home`, `--home`; not `userHome` or `welcomeHome`) (`HOME=/home/<name>`, `"homedir": "/Users/<name>"`) or the argument of `cd`;
- the same after a one-letter option (`-I/home/<name>/<more>`), after `@` (`curl -d @/home/<name>/<file>`), and after an escaped newline, return or tab inside a string (`\n/home/<name>/<more>`);
- the dashed form the Claude Code CLI writes in project directory names (`X--Users-<name>-...`), in any letter case.

Not refused:

- without a drive, a path with nothing under the folder (a route such as `/home/<page>`, or `/users/42`) and any other letter case (`/users/<name>/orders`);
- a path that is part of a longer word or URL (`https://example.com/home/<name>/x`, `src/home/<name>/x`), or that follows `~`;
- an import alias: a quote, `@`, and a lower-case `/home/...` (`"@/home/<dir>/Hero"`). `/Users/...` and drive forms behind `@` are refused;
- a folder name that is only digits;
- a folder name on the stock list, in any letter case: `you`, `me`, `user`, `username`, `name`, `yourname`, `your-name`, `your_name`, `yourusername`, `your-username`, `your_username`, `myuser`, `myname`, `example`, `demo`, `foo`, `bar`, `test`, `tester`, `node`, `runner`, `runneradmin`, `ubuntu`, `debian`, `vscode`, `codespace`, `gitpod`, `coder`, `linuxbrew`, `root`, `app`, `appuser`, `site`, `admin`, `administrator`, `guest`, `shared`, `public`, `default`, `ec2-user`, `azureuser`, `vagrant`, `docker`, `containeradministrator`, `containeruser`, `nonroot`, `git`, `jenkins`, `circleci`, `travis`, `distiller`, `vsts`, `deploy`, `builder`, `ci`, `build`, `airflow`, `jovyan`, `pptruser`, `nobody`, `www-data`, `pi`;
- anything that is not a name: `/home/<you>`, `$HOME`, `%USERPROFILE%`.

The guard cannot tell a person's folder from any other folder name. **The reliable net for your own paths is your own account name in `private-patterns`**: it is then refused wherever it appears, in any spelling of the path.

### Session ids

A UUID-shaped id (`8-4-4-4-12` hex digits) is refused only where it reads as a session reference:

- after the word `session`, as a key or in a sentence, in any letter case: `session_id=<id>`, `"sessionId": "<id>"`, `session-id: <id>`, `session <id>`;
- as the name of a transcript file, `<id>.jsonl`, as the Claude Code CLI writes it.

Every other UUID-shaped id passes: project and interface ids, protocol constants, test fixtures. Invented session ids for tests and docs use the form `00000000-0000-4000-8000-xxxxxxxxxxxx`, which is never refused.

A team that wants every UUID-shaped id refused adds this line to `private-patterns`:

```
[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}
```

### Secret shapes

Each is a prefix or form that a provider gives its keys, at the start of a word and followed by enough key material that documentation placeholders do not match.

| Shape | Form |
|---|---|
| Anthropic key | `sk-ant-` and 8 or more characters |
| Google API key | `AIza` and 35 characters |
| GitHub token | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and 20 or more characters; `github_pat_` and 20 or more |
| GitLab token | `glpat-` and 20 or more characters |
| Slack token | `xox`, one letter, `-`, and 10 or more characters |
| Slack webhook URL | `hooks.slack.com/services/T.../B.../` and 16 or more characters |
| Hugging Face token | `hf_` and 30 or more letters and digits |
| npm token | `npm_` and 36 letters and digits |
| PEM private key | a `-----BEGIN ... PRIVATE KEY` header of any kind |
| AWS access key id | `AKIA` or `ASIA` and exactly 16 upper-case letters or digits |
| JSON Web Token | three base64url parts joined by dots, the first two starting with `eyJ` |
| `sk-` key | `sk-proj-`, `sk-svcacct-`, `sk-admin-` or `sk-or-v1-` and 32 or more characters; or `sk-` and 32 or more letters and digits |
| `sk_` / `rk_` key | `sk_live_`, `sk_test_`, `rk_live_` or `rk_test_` and 20 or more letters and digits |
| Perplexity key | `pplx-` and 32 or more letters and digits |
| URL with a password | `<scheme>://<user>:<password>@` for any scheme (`https`, `ftp`, `sftp`, `smtp`, `ldap`, `clickhouse`, ...), in any letter case; database URLs (PostgreSQL, MySQL, MariaDB, MongoDB, Redis, AMQP, SQL Server, Oracle, Neo4j, Bolt) also with a driver (`postgresql+psycopg2://`, `mongodb+srv://`) |

Not refused, for every shape but the URL:

- a value that holds one of the words `example`, `placeholder`, `dummy`, `sample`, `redacted`, `changeme`, or `your-`, `your_`, `-here`, `_here`, in any letter case;
- a value with the same character eight times in a row (`sk-xxxxxxxx...`).

Not refused, for a URL with a password:

- a password that is, as a whole, a variable or a bracketed placeholder: `$VAR`, `${VAR}`, `$(command)`, `<...>`, `{...}`, `{{...}}`, `[...]`, `%s`, `%(...)s`, `#{...}`. A real password that merely contains such characters is refused;
- a password that is the same as the user name;
- a password without a digit that holds one of the words `password`, `passwd`, `secret`, `changeme`, `example`, `placeholder`, `redacted`, `your`, in any letter case (`YOUR_PASSWORD`, `mysecretpassword`). With a digit in it, it is refused (`SuperSecret2024!`);
- a password that is one of the stock words, in any letter case: `pass`, `pw`, `pwd`, `test`, `user`, `username`, `root`, `admin`, `guest`, `token`, `key`, `apikey`, `api_key`, `pat`, `postgres`, `mysql`, `mariadb`, `mongo`, `mongodb`, `redis`, `rabbitmq`, `neo4j`, `sa`, `foo`, `bar`, or only `x`, `*` or `.` characters.

The password runs to the last `@` before whitespace, `?`, `#`, a comma, a quote or a `/`, so a password may itself hold `@`, and `https://host:8443/@scope/package` is not taken for one. In a database URL the password may also hold `/`.

A JSON Web Token in a test fixture and a provider's published test key are refused like real ones: the guard cannot tell them apart. Assemble such values at run time in tests, add the line to the [allow list](#a-false-positive-that-keeps-coming-back), or use the [reviewed exception](#a-reviewed-exception).

The list is short on purpose: every shape has to be unlikely in ordinary code. A key with no recognisable form (a bare hex or base64 string, a password in a `.env` line) is not caught. If your work uses such keys, add a pattern for them to `private-patterns`.

## Local files

The names that are private to a person, a team or a deployment must not be in the repository, so the guard reads them from files in `<git dir>/hooks/`. They are never tracked, and each clone has its own. A missing file is an empty list. In all of them, blank lines and lines starting with `#` are ignored, and so is a byte-order mark at the start. Save them as UTF-8 or plain ASCII: a file with NUL bytes in it (UTF-16) refuses every push, with a message that names the file.

| File | One per line | Meaning |
|---|---|---|
| `private-paths` | a path relative to the repository root | Exact match. A line that ends in `/` matches everything under that directory. |
| `private-patterns` | an extended regular expression (`grep -E`), matched without regard to case | Refused in added lines, commit and tag messages, the paths of changed files, the content of binary files, and the names of pushed branches and tags. The guard prints the matched text, never the patterns. |
| `private-emails` | an extended regular expression (`grep -E`), matched without regard to case | Refused as the author or committer e-mail of a commit, an address in a trailer of its message, or the tagger e-mail of an annotated tag. |
| `private-remotes` | a remote URL, exactly as `git remote get-url --push <name>` prints it | Pushes to this URL are not checked. |
| `public-remotes` | a remote URL, exactly as `git remote get-url <name>` prints it | What this remote already has counts as published, for a push to any remote. See [Forks](#forks). |
| `guard-allow` | an extended regular expression (`grep -E`), letter case kept | A line of searched text that matches is exempt from the built-in rules. See [A false positive that keeps coming back](#a-false-positive-that-keeps-coming-back). |

The e-mail check is off until you create `private-emails`. Commit with whatever address your project expects, and list the ones that must not appear. For example, to keep the addresses of one mail domain out of a repository:

```
# <git dir>/hooks/private-emails
@mail\.example\.org$
```

## Which pushes are checked

Every push is checked unless the URL being pushed to is listed in `private-remotes`. The remote's name plays no part in that, so a push by URL and a remote with an unusual name are checked like any other. A push that only deletes refs publishes nothing and passes.

## Which commits are checked

For a new ref: every commit reachable from the pushed commit that is not already on a remote-tracking ref that counts. For an existing ref: the same, minus what is reachable from the ref's current commit on the remote. So a branch that was rebased onto a newer upstream and is pushed again to the same remote is judged on its own commits, not on the upstream commits its old tip lacked.

The tracking refs that count are those of **the remote being pushed to**, and those of any remote listed in `public-remotes`. A commit that only some other remote has, private or not, is new to this one and is checked: an internal mirror having a commit says nothing about whether it may go to a public remote. With remotes named `a` and `a/b`, a tracking ref under `a/b/` belongs to `a/b` only.

The remote being pushed to is found by name: git tells the hook which configured remote the push goes to, so fetch and push URLs that are spelled differently (an `insteadOf` or `pushInsteadOf` rewrite, https for fetching and ssh for pushing) are still the same remote. For a push by URL, it is the configured remote with that push URL. These remotes are left out, because their tracking refs may describe a repository other than the one pushed to:

- a remote with an explicit `pushurl`, and a remote with several push URLs;
- a remote that says a pushed branch does not exist while this clone has a tracking ref for that branch. That is what a remote looks like after `git remote set-url` pointed it at another repository: the old tracking refs are still there. The guard says so, and checks the whole history. It is also what a branch looks like that the host deleted after its pull request was merged: then old, already published commits can be refused, and the refusal ends with `if these commits are already on <remote>, run git fetch --prune <remote> and push again`.

List such a remote in `public-remotes` if what it has is public.

The trade-off that remains: the guard trusts this clone's remote-tracking refs as the record of what a remote has. They are written by a fetch or by a push that went through, but a tracking ref that was set by hand can excuse a commit the remote does not in fact have. And after `git remote set-url`, a push that names only refs the old repository never had (a tag pushed first, or a new branch name) is not noticed: the old tracking refs still count, so history the old repository had reaches the new one unchecked. Run `git fetch --prune <remote>` after changing a remote's URL. Treating every such push as suspect would check the whole history on every new branch, so the guard does not. It makes no network calls.

An annotated tag object is read on every push of that tag, unless it is listed in the exception below.

### Forks

With a fork, a new branch starts from the upstream project's history, which the fork's tracking refs may not show (a new fork, or one that is behind). By default all of that history is then checked on the first push, and old commits you did not write can stop it. Tell the guard that the upstream remote is public, once per clone:

```bash
git remote get-url upstream >> "$(git rev-parse --git-common-dir)/hooks/public-remotes"
```

From then on, commits that `upstream`'s tracking refs show are skipped for pushes to any remote, and only your own commits are checked. Do this only for a remote whose content is as public as the place you push to. Never list an internal remote there.

The same line helps when one repository is reached under two remotes, or when a remote has an explicit `pushurl`.

## It fails closed

If a git, grep, sed or awk command fails, the push is refused: for example when the remote's current commit is not in the local repository (fetch first), when a line of `private-patterns`, `private-emails` or `guard-allow` is not a valid regular expression, when a line of `guard-allow` matches an empty line, when a changed binary file cannot be read, when a pushed commit is missing from what git printed, or when the temporary directory cannot be written (a full disk).

## A false positive that keeps coming back

When a built-in rule keeps refusing something harmless (a test fixture, a route that looks like a home folder, a published test key), add a pattern for that line to `<git dir>/hooks/guard-allow`:

```
# <git dir>/hooks/guard-allow
^expected: /home/
'\.\./home/(components|pages)/
```

Each line is an extended regular expression, with letter case kept. A line of searched text that matches one (an added line, a message line, a file path, a line of a binary file) is exempt from the built-in rules: user folders, session ids and links, secret shapes. It is never exempt from `private-patterns`, `private-paths` or `private-emails`, and the list cannot exempt a whole commit. Keep the patterns narrow: everything on a matching line passes the built-in rules. A line that matches an empty line (`x*`, `a|`, `.*`) would match every line, so the push is refused and the message names that line.

## A reviewed exception

When a hit is deliberate or a one-off, and you have looked at the commit, name it by its **full** hash, as the refusal prints it:

```bash
UNDERTOW_GUARD_ALLOW=<full commit hash> git push origin my-branch
```

Several hashes are separated by commas. A listed commit is not checked at all, and the guard says so on each push. For an annotated tag, list the hash of the tag object (`git rev-parse <tag>`); the commit it names is still checked like any other. A short hash does not work, so the exception cannot happen by accident; prefer fixing the commit.

## Limits

- It does nothing about history that is already published. A commit the remote already has is never read, so anything that reached the remote before the guard was installed, or before a shape or pattern was added, stays there. Finding and removing that is a separate job (a history rewrite, and rotating any exposed secret).
- It checks added content only. Removing a line does not remove it from history.
- It checks what git pushes. It cannot see text typed on the hosting site: pull request and issue titles, bodies, comments and reviews.
- It is per clone. A clone where nobody ran the installer has no guard, and `git push --no-verify` skips it.
- Ref names are matched against `private-patterns` only, not against the built-in shapes. Author, committer and tagger names are not read, only their e-mail addresses, and only against `private-emails`.
- User folders:
  - Without a drive, a folder with nothing under it is refused only as the value of a `home` key or the argument of `cd` (or when the name has a character outside ASCII), and `/users/` or `/Home/` in another letter case is not refused.
  - A name with a space in it is recognised only up to the space, and without a drive only under `/Users`.
  - A real folder whose name is on the stock list, or only digits, is not refused.
  - A route with a further segment under it (`/home/<section>/<page>`), a relative import of a directory called `home` (`'../home/<a>/<b>'`), a `home:` key with a route as its value, and any example name that is not on the stock list are refused. Use `<name>` in documentation, and the allow list for code.
  - A path that starts with a one-letter segment followed by `users` or `home` (`/s/users/<name>`) is read as a path behind a drive, and refused.
  - A quote, `@` and a lower-case `/home/<name>/...` is taken for an import alias and passes, also when it is a real path.
  - The dashed project-directory form is recognised only with a drive letter and an ASCII name.
- Session ids: a UUID-shaped id that is not next to the word `session` and does not name a `.jsonl` file passes, whatever it identifies.
- Secret shapes cover the forms listed above and nothing else. A real key that happens to hold an excused word, or the same character eight times in a row, is not refused.
- URLs with a password: a password that holds whitespace, `?`, `#`, a comma or a quote is not recognised, and a real password that is a stock word, holds a placeholder word and no digit, or equals the user name is not refused. Text that looks like `<database scheme>://<host>:<port>/...@` with no space before the `@` is refused.
- Files git does not diff as text:
  - They are searched whole on every commit that changes them. Changing or appending to such a file reads all of it again, so a hit that was already published is reported again; use the reviewed exception.
  - Compressed or encoded content (an archive, a compressed image, a PDF stream, a base64 string) is searched as the bytes it is stored as: text inside it is not found.
  - Session ids and session links in them are not reported.
  - One whose path git prints in quotes (a path with a double quote, a backslash or a control character) cannot be read, and the push is refused.
- Renames: only an exact rename is recognised. A file that is renamed and edited in the same commit, or copied, is read whole as a new file.
- Pattern matching is literal: a private name that is split, encoded or misspelled is not caught, and a built-in shape can match harmless text (then use the allow list or the reviewed exception).
- Commit messages are read as UTF-8 where git can convert them; text is matched as bytes.
- What was tested: the script and its tests run under bash and dash in Git Bash on Windows. It has not been run on Linux or macOS (BSD `grep`, `sed` and `awk`). The test that a signal removes the temporary directory runs on Linux and macOS only; on Windows a process that is terminated from outside gets no signal, and its temporary directory stays behind until you remove it.
