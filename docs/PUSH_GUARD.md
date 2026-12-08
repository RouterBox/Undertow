# Push guard

A `pre-push` hook that reads what you are about to publish and refuses the push when it finds something that belongs to one machine or one deployment rather than to the project. It is a tracked script, `scripts/pre-push-guard.sh`, that every clone can install.

## Install

```bash
sh scripts/install-hooks.sh
```

This copies the script to `<git dir>/hooks/pre-push`. Linked worktrees share that hooks folder, so one install covers them all. Run it again after the script changes: the installed hook is a copy, so it does not depend on which branch is checked out, and a branch cannot change the guard that checks it. A `pre-push` hook that was already there is moved to `pre-push.before-guard`.

It needs git, a POSIX shell, `grep`, `sed`, `sort` and `tr` (Git Bash on Windows has them).

While it runs it keeps the text it is checking in a directory of its own under `$TMPDIR` (or `/tmp`), readable only by you. The directory is removed when the script ends, also when it is interrupted (HUP, INT, TERM). The automated test for that runs on Linux and macOS only: on Windows the test runner cannot deliver a signal to the shell.

The tracked script holds only generic shapes. It names no person, organisation, project or host; anything of that kind belongs in the [local files](#local-files) of your own clone. Your own git configuration (signature display, diff drivers, colours, prefixes, rename detection) does not change what it reads.

## What it checks

For every ref being pushed, the guard looks at the commits the remote does not have yet (see [Which commits are checked](#which-commits-are-checked)). In those commits it reads:

- the **added lines** of the diff;
- the **commit message**;
- the **path** of every file the commit adds or changes, binary files included;
- the **whole new content of files git does not diff as text**: binary files, UTF-16 text, and files with the `-diff` attribute. NUL bytes are dropped first, so UTF-16 text reads as text. These files are searched for user-folder paths, secret shapes and private patterns, not for UUID-shaped ids or session links, because image and document formats carry ids of their own;
- the **author and committer e-mail**, only against the local `private-emails` file.

A file that was only renamed, with its content unchanged, is not read again: only its new path is searched.

When the pushed ref is an **annotated tag**, it also reads the tag's message and the tagger's e-mail. The **name of every pushed branch and tag** is matched against the local `private-patterns` file.

The push is refused when any of these appear:

| Check | Refused | Not refused |
|---|---|---|
| Path under a user folder | see [User folders](#user-folders) | routes, service accounts, shared folders and placeholders, listed there |
| UUID-shaped id | any `8-4-4-4-12` hex string | invented ids of the form `00000000-0000-4000-8000-xxxxxxxxxxxx` (use these in tests and docs); ids inside binary files |
| Session link | a link to a web session, as the Claude Code CLI writes it | the same inside binary files |
| Secret shape | see [Secret shapes](#secret-shapes) | bare prefixes and placeholders, listed there |
| Private path | a path listed in the local `private-paths` file | a commit that only deletes that path |
| Private pattern | a match for a pattern in the local `private-patterns` file | |
| Private e-mail | an author, committer or tagger e-mail that matches a pattern in the local `private-emails` file | every address, when that file does not exist |

On a hit it prints where it is, the kind of hit and the matched text, then exits non-zero so git stops the push. Where it is: the commit's short hash and one of the file and line number, `(commit message)` and the line, the file and `(file path)`, or the file and `(binary file)`; for a tag, `tag <name> (tag message)` and the line; for a ref, its name and `(ref name)`.

### User folders

A folder name is made of letters, digits, `_`, `.` and `-`, and may hold characters outside ASCII.

Refused:

- behind a drive (`X:`, `/x/` or `/mnt/x/`), with either slash and in any letter case: `X:\Users\<name>` and the same with `home`;
- without a drive, spelled as macOS and Linux spell them and with something under the folder: `/Users/<name>/<more>` and `/home/<name>/<more>`. A name with a character outside ASCII is refused even with nothing under it;
- the same after a one-letter option, as in `-I/home/<name>/<more>`;
- the dashed form the Claude Code CLI writes in project directory names (`X--Users-<name>-...`), in any letter case.

Not refused:

- without a drive, a path with nothing under the folder (`/home/dashboard`, `/users/42`, `"@/home/index"`) and any other letter case (`/users/<name>/orders`);
- a path that is part of a longer word or URL (`https://example.com/home/<name>/x`, `src/home/<name>/x`), or that follows `@` or `~`, as import aliases do (`@/home/components/Hero`);
- a folder name that is only digits;
- a folder name on the stock list, in any letter case: `you`, `me`, `user`, `username`, `name`, `yourname`, `your-name`, `your_name`, `yourusername`, `your-username`, `your_username`, `myuser`, `myname`, `example`, `foo`, `bar`, `test`, `tester`, `node`, `runner`, `runneradmin`, `ubuntu`, `debian`, `vscode`, `codespace`, `gitpod`, `linuxbrew`, `root`, `app`, `admin`, `administrator`, `guest`, `shared`, `public`, `default`, `ec2-user`, `vagrant`, `docker`, `git`, `jenkins`, `circleci`, `travis`, `vsts`, `deploy`, `ci`, `build`, `nobody`, `www-data`, `pi`;
- anything that is not a name: `/home/<you>`, `$HOME`, `%USERPROFILE%`.

### Secret shapes

Each is a prefix or form that a provider gives its keys, at the start of a word and followed by enough key material that documentation placeholders do not match.

| Shape | Form |
|---|---|
| Anthropic key | `sk-ant-` and 8 or more characters |
| Google API key | `AIza` and 35 characters |
| GitHub token | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and 20 or more characters; `github_pat_` and 20 or more |
| Slack-style token | `xox`, one letter, `-`, and 10 or more characters |
| PEM private key | a `-----BEGIN ... PRIVATE KEY` header of any kind |
| AWS access key id | `AKIA` or `ASIA` and exactly 16 upper-case letters or digits |
| JSON Web Token | three base64url parts joined by dots, the first two starting with `eyJ` |
| `sk-` key | `sk-proj-`, `sk-svcacct-`, `sk-admin-` or `sk-or-v1-` and 32 or more characters; or `sk-` and 32 or more letters and digits |
| `sk_` / `rk_` key | `sk_live_`, `sk_test_`, `rk_live_` or `rk_test_` and 20 or more letters and digits |
| Perplexity key | `pplx-` and 32 or more letters and digits |
| Database URL with a password | `<scheme>://<user>:<password>@` for PostgreSQL, MySQL, MariaDB, MongoDB, Redis, AMQP, SQL Server, Neo4j and Bolt URLs, the scheme in any letter case |

Not refused, for every shape but the database URL:

- a value that holds one of the words `example`, `placeholder`, `dummy`, `sample`, `redacted`, `changeme`, or `your-`, `your_`, `-here`, `_here`, in any letter case;
- a value with the same character eight times in a row (`sk-xxxxxxxx...`).

Not refused, for a database URL:

- a password that is, as a whole, a variable or a bracketed placeholder: `$VAR`, `${VAR}`, `$(command)`, `<...>`, `{...}`, `{{...}}`, `[...]`, `%s`, `%(...)s`, `#{...}`. A real password that merely contains such characters is refused;
- a password that is the same as the user name;
- a password that holds one of the words `password`, `passwd`, `secret`, `changeme`, `example`, `placeholder`, `your`, in any letter case;
- a password that is one of the stock words, in any letter case: `pass`, `pw`, `pwd`, `test`, `user`, `username`, `root`, `admin`, `guest`, `postgres`, `mysql`, `mariadb`, `mongo`, `mongodb`, `redis`, `rabbitmq`, `neo4j`, `sa`, `foo`, `bar`, or only `x`, `*` or `.` characters.

A JSON Web Token in a test fixture and a provider's published test key are refused like real ones: the guard cannot tell them apart. Assemble such values at run time in tests, or use the [reviewed exception](#a-reviewed-exception).

The list is short on purpose: every shape has to be unlikely in ordinary code. A key with no recognisable form (a bare hex or base64 string, a password in a `.env` line) is not caught. If your work uses such keys, add a pattern for them to `private-patterns`.

## Local files

The names that are private to a person, a team or a deployment must not be in the repository, so the guard reads them from files in `<git dir>/hooks/`. They are never tracked, and each clone has its own. A missing file is an empty list. In all of them, blank lines and lines starting with `#` are ignored.

| File | One per line | Meaning |
|---|---|---|
| `private-paths` | a path relative to the repository root | Exact match. A line that ends in `/` matches everything under that directory. |
| `private-patterns` | an extended regular expression (`grep -E`), matched without regard to case | Refused in added lines, commit and tag messages, the paths of changed files, the content of binary files, and the names of pushed branches and tags. The guard prints the matched text, never the patterns. |
| `private-emails` | an extended regular expression (`grep -E`), matched without regard to case | Refused as the author or committer e-mail of a commit, or the tagger e-mail of an annotated tag. |
| `private-remotes` | a remote URL, exactly as `git remote get-url --push <name>` prints it | Pushes to this URL are not checked. |
| `public-remotes` | a remote URL, exactly as `git remote get-url <name>` prints it | What this remote already has counts as published, for a push to any remote. See [Forks](#forks). |

The e-mail check is off until you create `private-emails`. Commit with whatever address your project expects, and list the ones that must not appear. For example, to keep a personal address out of a work repository:

```
# <git dir>/hooks/private-emails
@(gmail|outlook|hotmail|yahoo)\.
```

## Which pushes are checked

Every push is checked unless the URL being pushed to is listed in `private-remotes`. The remote's name plays no part in that, so a push by URL and a remote with an unusual name are checked like any other.

## Which commits are checked

For a new ref: every commit reachable from the pushed commit that is not already on a remote-tracking ref that counts. For an existing ref: the same, minus what is reachable from the ref's current commit on the remote. So a branch that was rebased onto a newer upstream and is pushed again to the same remote is judged on its own commits, not on the upstream commits its old tip lacked.

The tracking refs that count are those of **the remote being pushed to**, and those of any remote listed in `public-remotes`. A commit that only some other remote has, private or not, is new to this one and is checked: an internal mirror having a commit says nothing about whether it may go to a public remote.

The remote being pushed to is found by name: git tells the hook which configured remote the push goes to, so fetch and push URLs that are spelled differently (an `insteadOf` or `pushInsteadOf` rewrite, https for fetching and ssh for pushing) are still the same remote. For a push by URL, it is the configured remote with that push URL. Two kinds of remote are left out, because their tracking refs may describe a repository other than the one pushed to: a remote with an explicit `pushurl`, and a remote with several push URLs. List such a remote in `public-remotes` if what it has is public.

The trade-off that remains: the guard trusts this clone's remote-tracking refs as the record of what a remote has. They are written by a fetch or by a push that went through, but a tracking ref that was set by hand can excuse a commit the remote does not in fact have.

An annotated tag object is read on every push of that tag, unless it is listed in the exception below.

### Forks

With a fork, a new branch starts from the upstream project's history, which the fork's tracking refs may not show (a new fork, or one that is behind). By default all of that history is then checked on the first push, and old commits you did not write can stop it. Tell the guard that the upstream remote is public, once per clone:

```bash
git remote get-url upstream >> "$(git rev-parse --git-common-dir)/hooks/public-remotes"
```

From then on, commits that `upstream`'s tracking refs show are skipped for pushes to any remote, and only your own commits are checked. Do this only for a remote whose content is as public as the place you push to. Never list an internal remote there.

The same line helps when one repository is reached under two remotes, or when a remote has an explicit `pushurl`.

## It fails closed

If a git or grep command fails, the push is refused: for example when the remote's current commit is not in the local repository (fetch first), when a line of `private-patterns` or `private-emails` is not a valid regular expression, or when a changed binary file cannot be read.

## A reviewed exception

When a hit is a false positive, or deliberate, and you have looked at the commit, name it by its **full** hash:

```bash
UNDERTOW_GUARD_ALLOW=<full 40-character commit hash> git push origin my-branch
```

Several hashes are separated by commas. A listed commit is not checked at all, and the guard says so on each push. For an annotated tag, list the hash of the tag object (`git rev-parse <tag>`); the commit it names is still checked like any other. A short hash does not work, so the exception cannot happen by accident; prefer fixing the commit.

## Limits

- It does nothing about history that is already published. A commit the remote already has is never read, so anything that reached the remote before the guard was installed, or before a shape or pattern was added, stays there. Finding and removing that is a separate job (a history rewrite, and rotating any exposed secret).
- It checks added content only. Removing a line does not remove it from history.
- It checks what git pushes. It cannot see text typed on the hosting site: pull request and issue titles, bodies, comments and reviews.
- It is per clone. A clone where nobody ran the installer has no guard, and `git push --no-verify` skips it.
- Ref names are matched against `private-patterns` only, not against the built-in shapes. Author, committer and tagger names are not read, only their e-mail addresses, and only against `private-emails`.
- User folders:
  - A folder name with a space in it is recognised only up to the space.
  - Without a drive, a folder with nothing under it is not refused (unless the name has a character outside ASCII), and neither is `/users/` or `/Home/` in another letter case.
  - A real folder whose name is on the stock list, or only digits, is not refused.
  - A route with a further segment under it (`/home/<section>/<page>`) is refused, and so is any example name that is not on the stock list. Use `<name>` in documentation.
  - A path that starts with a one-letter segment followed by `users` or `home` (`/s/users/<name>`) is read as a path behind a drive, and refused.
  - The dashed project-directory form is recognised only with a drive letter and an ASCII name.
- Secret shapes cover the forms listed above and nothing else. A real key that happens to hold an excused word, or the same character eight times in a row, is not refused.
- Database URLs: a password that holds whitespace, `@`, `?`, `#`, a comma or a quote is not recognised, and a real password that is a stock word, holds a placeholder word or equals the user name is not refused. Text that looks like `<scheme>://<host>:<port>/...@` with no space before the `@` is refused.
- Files git does not diff as text:
  - They are searched whole on every commit that changes them. Changing or appending to such a file reads all of it again, so a hit that was already published is reported again; use the reviewed exception.
  - They are read line by line in the shell, so a commit with very large binary files is slow to check.
  - Compressed or encoded content (an archive, a compressed image, a PDF stream, a base64 string) is searched as the bytes it is stored as: text inside it is not found.
  - UUID-shaped ids and session links in them are not reported.
  - One whose path git prints in quotes (a path with a double quote, a backslash or a control character) cannot be read, and the push is refused.
- Renames: only an exact rename is recognised. A file that is renamed and edited in the same commit, or copied, is read whole as a new file.
- Pattern matching is literal: a private name that is split, encoded or misspelled is not caught, and a built-in shape can match harmless text (then use the reviewed exception).
- Commit messages are read in the encoding git prints them in; text is matched as bytes.
