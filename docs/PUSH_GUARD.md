# Push guard

A `pre-push` hook that reads what you are about to publish and refuses the push when it finds something that belongs to one machine or one deployment rather than to the project. It is a tracked script, `scripts/pre-push-guard.sh`, that every clone can install.

## Install

```bash
sh scripts/install-hooks.sh
```

This copies the script to `<git dir>/hooks/pre-push`. Linked worktrees share that hooks folder, so one install covers them all. Run it again after the script changes: the installed hook is a copy, so it does not depend on which branch is checked out, and a branch cannot change the guard that checks it. A `pre-push` hook that was already there is moved to `pre-push.before-guard`.

It needs git, a POSIX shell, `grep`, `sed`, `sort` and `tr` (Git Bash on Windows has them).

The tracked script holds only generic shapes. It names no person, organisation, project or host; anything of that kind belongs in the [local files](#local-files) of your own clone.

## What it checks

For every ref being pushed, the guard looks at the commits the remote does not have yet (see [Which commits are checked](#which-commits-are-checked)). In those commits it reads:

- the **added lines** of the diff;
- the **commit message**;
- the **path** of every file the commit adds or changes, binary files included;
- the **whole new content of files git does not diff as text**: binary files, UTF-16 text, and files with the `-diff` attribute. NUL bytes are dropped first, so UTF-16 text reads as text;
- the **author and committer e-mail**, only against the local `private-emails` file.

When the pushed ref is an **annotated tag**, it also reads the tag's message and the tagger's e-mail.

The push is refused when any of these appear:

| Check | Refused | Not refused |
|---|---|---|
| Path under a user folder | a Windows home path behind a drive (`X:`, `/x/` or `/mnt/x/`), with either slash and in any letter case; `/Users/<name>` and `/home/<name>` as macOS and Linux spell them; and the dashed form Claude Code uses in project directory names, in any letter case | placeholders: `/home/<you>`, `$HOME`, `%USERPROFILE%`, and the folder names `YOU`, `you`, `username`, `USERNAME`, `user`, `USER`, `name`, `NAME`. Without a drive, other letter cases, so a route such as `/users/42` passes |
| UUID-shaped id | any `8-4-4-4-12` hex string | invented ids of the form `00000000-0000-4000-8000-xxxxxxxxxxxx` (use these in tests and docs) |
| Session link | a link to a Claude Code web session | |
| Secret shape | see [Secret shapes](#secret-shapes) | a bare prefix, or a placeholder too short to be a key, such as `sk-ant-...` |
| Private path | a path listed in the local `private-paths` file | a commit that only deletes that path |
| Private pattern | a match for a pattern in the local `private-patterns` file | |
| Private e-mail | an author, committer or tagger e-mail that matches a pattern in the local `private-emails` file | every address, when that file does not exist |

On a hit it prints where it is, the kind of hit and the matched text, then exits non-zero so git stops the push. Where it is: the commit's short hash and one of the file and line number, `(commit message)` and the line, the file and `(file path)`, or the file and `(binary file)`; for a tag, `tag <name> (tag message)` and the line.

### Secret shapes

Each is a prefix or form that a provider gives its keys, followed by enough key material that documentation placeholders do not match.

| Shape | Form |
|---|---|
| Anthropic key | `sk-ant-` and key material |
| Google API key | `AIza` and 35 characters |
| GitHub token | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and 20 or more characters; `github_pat_` and 20 or more |
| Slack-style token | `xox`, one letter, `-`, and 10 or more characters |
| PEM private key | a `-----BEGIN ... PRIVATE KEY` header of any kind |
| AWS access key id | `AKIA` or `ASIA` and exactly 16 upper-case letters or digits |
| JSON Web Token | three base64url parts joined by dots, the first two starting with `eyJ` |
| `sk-` key | `sk-proj-`, `sk-svcacct-`, `sk-admin-` or `sk-or-v1-` and 32 or more characters; or `sk-` and 32 or more letters and digits |
| `sk_` / `rk_` key | `sk_live_`, `sk_test_`, `rk_live_` or `rk_test_` and 20 or more letters and digits |
| Perplexity key | `pplx-` and 32 or more letters and digits |
| Database URL with a password | `scheme://user:password@` for PostgreSQL, MySQL, MariaDB, MongoDB, Redis, AMQP, SQL Server, Neo4j and Bolt URLs. Not refused: a password written as a variable or placeholder (`${DB_PASS}`, `<password>`, `{password}`, `%s`) or one of the stock words `password`, `pass`, `passwd`, `pwd`, `secret`, `changeme`, `example`, `test`, `user`, `username`, `root`, `admin`, `guest`, `postgres`, `mysql`, `redis`, `neo4j` |

The list is short on purpose: every shape has to be unlikely in ordinary code. A key with no recognisable form (a bare hex or base64 string, a password in a `.env` line) is not caught. If your work uses such keys, add a pattern for them to `private-patterns`.

## Local files

The names that are private to a person, a team or a deployment must not be in the repository, so the guard reads them from files in `<git dir>/hooks/`. They are never tracked, and each clone has its own. A missing file is an empty list. In all four, blank lines and lines starting with `#` are ignored.

| File | One per line | Meaning |
|---|---|---|
| `private-paths` | a path relative to the repository root | Exact match. A line that ends in `/` matches everything under that directory. |
| `private-patterns` | an extended regular expression (`grep -E`), matched without regard to case | Refused in added lines, commit and tag messages, the paths of changed files, and the content of binary files. The guard prints the matched text, never the patterns. |
| `private-emails` | an extended regular expression (`grep -E`), matched without regard to case | Refused as the author or committer e-mail of a commit, or the tagger e-mail of an annotated tag. |
| `private-remotes` | a remote URL, exactly as `git remote get-url --push <name>` prints it | Pushes to this URL are not checked. |

The e-mail check is off until you create `private-emails`. Commit with whatever address your project expects, and list the ones that must not appear. For example, to keep a personal address out of a work repository:

```
# <git dir>/hooks/private-emails
@(gmail|outlook|hotmail|yahoo)\.
```

## Which pushes are checked

Every push is checked unless the URL being pushed to is listed in `private-remotes`. The remote's name plays no part, so a push by URL and a remote with an unusual name are checked like any other.

## Which commits are checked

For a new ref: every commit reachable from the pushed commit that is not already on a remote-tracking ref of **the remote being pushed to**. For an existing ref: the same, minus what is reachable from the ref's current commit on the remote. So a branch that was rebased onto a newer upstream and is pushed again to the same remote is judged on its own commits, not on the upstream commits its old tip lacked.

Only the remote being pushed to counts. A commit that some other remote has, private or not, is new to this one and is checked: an internal mirror having a commit says nothing about whether it may go to a public remote. A configured remote is taken to be the one being pushed to when the URL of the push is its only URL, for fetching and for pushing. If a remote has separate fetch and push URLs, or several of either, its tracking refs may describe another repository, so they excuse nothing; the same holds for a push to a URL that no configured remote has.

One consequence: the first push of a branch to a second remote (a fork, a mirror) checks everything that remote's tracking refs do not show, which can be the whole history. Fetch from that remote first, so that the guard knows what it already has.

The trade-off that remains: the guard trusts this clone's remote-tracking refs for that remote as the record of what it already has. They are written by a fetch or by a push that went through, but a tracking ref that was set by hand can excuse a commit the remote does not in fact have.

An annotated tag object is read on every push of that tag, unless it is listed in the exception below.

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
- It checks what git pushes. It cannot see text typed on the hosting site: pull request and issue titles, bodies, comments and reviews. It does not check the names of the branches and tags being pushed.
- It is per clone. A clone where nobody ran the installer has no guard, and `git push --no-verify` skips it.
- Files git does not diff as text are searched whole on every commit that changes them, not only for what the change added, and line by line in the shell, so a commit with very large binary files is slow to check. Compressed or encoded content (an archive, an image, a PDF, a base64 string) is searched as the bytes it is stored as: text inside it is not found.
- A changed binary file whose path git prints in quotes (a path with a double quote, a backslash or a control character) cannot be read, and the push is refused.
- Pattern matching is literal: a private name that is split, encoded or misspelled is not caught, and a built-in shape can match harmless text (then use the exception above).
- Secret shapes cover the forms listed above and nothing else.
- Without a drive letter, a user folder is recognised only as `/Users/<name>` or `/home/<name>`; the dashed project-directory form is recognised only with a drive letter.
- The e-mail check reads addresses only, not names, and only against `private-emails`.
