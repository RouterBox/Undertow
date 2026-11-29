# Push guard

A `pre-push` hook that reads what you are about to publish and refuses the push when it finds something that belongs to one machine or one deployment rather than to the project. It is a tracked script, `scripts/pre-push-guard.sh`, that every clone can install.

## Install

```bash
sh scripts/install-hooks.sh
```

This copies the script to `<git dir>/hooks/pre-push`. Linked worktrees share that hooks folder, so one install covers them all. Run it again after the script changes: the installed hook is a copy, so it does not depend on which branch is checked out, and a branch cannot change the guard that checks it. A `pre-push` hook that was already there is moved to `pre-push.before-guard`.

It needs git, a POSIX shell, `grep`, `sed` and `sort` (Git Bash on Windows has them).

## What it checks

For every ref being pushed, the guard looks at the commits the remote does not have yet (see [Which commits are checked](#which-commits-are-checked)). In those commits it reads the **added lines** of the diff (with the path of the file they are in), the **commit message**, the **author and committer e-mail**, and the **paths** the commit adds or changes.

The push is refused when any of these appear:

| Check | Refused | Not refused |
|---|---|---|
| Path under a user folder | a Windows, Linux or macOS home path with a real folder name, in any slash style, and the dashed form Claude Code uses in project directory names | placeholders: `/home/<you>`, `$HOME`, `%USERPROFILE%`, and the folder names `YOU`, `you`, `username`, `USERNAME`, `user`, `USER`, `name`, `NAME` |
| UUID-shaped id | any `8-4-4-4-12` hex string | invented ids of the form `00000000-0000-4000-8000-xxxxxxxxxxxx` (use these in tests and docs) |
| Session link | a link to a Claude Code web session | |
| Secret shape | the usual prefixes of Anthropic, Google, GitHub and Slack keys followed by key material, and a PEM private key header | a bare prefix or a placeholder such as `sk-ant-...` |
| Identity | an author or committer e-mail that is not a GitHub no-reply address (`...@users.noreply.github.com`, or `noreply@github.com` for commits GitHub made) | |
| Private path | a path listed in the local `private-paths` file | a commit that only deletes that path |
| Private pattern | a match for a pattern in the local `private-patterns` file | |

On a hit it prints the commit's short hash, the file and line number (or `(commit message)` and the line), the kind of hit and the matched text, then exits non-zero so git stops the push.

## Local files

The names that are private to a deployment must not be in the repository, so the guard reads them from files in `<git dir>/hooks/`. They are never tracked. A missing file is an empty list. In all three, blank lines and lines starting with `#` are ignored.

| File | One per line | Meaning |
|---|---|---|
| `private-paths` | a path relative to the repository root | Exact match. A line that ends in `/` matches everything under that directory. |
| `private-patterns` | an extended regular expression (`grep -E`), matched without regard to case | Refused in added lines, file paths and commit messages. The guard prints the matched text, never the patterns. |
| `private-remotes` | a remote URL, exactly as `git remote get-url --push <name>` prints it | Pushes to this URL are not checked. |

## Which pushes are checked

Every push is checked unless the URL being pushed to is listed in `private-remotes`. The remote's name plays no part, so a push by URL and a remote with an unusual name are checked like any other.

## Which commits are checked

For a new ref: every commit reachable from the pushed commit that is not already on a remote-tracking ref of a checked remote. For an existing ref: the same, minus what is reachable from the ref's current commit on the remote. So a branch that was rebased onto a newer upstream and is pushed again is judged on its own commits, not on the upstream commits its old tip lacked. Refs of a private remote do not count: a commit that only a private remote has is treated as new. The trade-off: the guard trusts this clone's remote-tracking refs (of every checked remote, not only the one being pushed to) as the record of what is already public. They are written by a fetch or by a push that went through, but a tracking ref that is stale, or was set by hand, can excuse a commit that is not in fact public on the remote being pushed to. New refs have always relied on this; existing refs now do too.

## It fails closed

If a git or grep command fails, the push is refused: for example when the remote's current commit is not in the local repository (fetch first), or when a line of `private-patterns` is not a valid regular expression.

## A reviewed exception

When a hit is a false positive, or deliberate, and you have looked at the commit, name it by its **full** hash:

```bash
UNDERTOW_GUARD_ALLOW=<full 40-character commit hash> git push origin my-branch
```

Several hashes are separated by commas. A listed commit is not checked at all, and the guard says so on each push. A short hash does not work, so the exception cannot happen by accident; prefer fixing the commit.

## Limits

- It checks what git pushes. It cannot see text typed on the hosting site: pull request and issue titles, bodies, comments and reviews.
- It is per clone. A clone where nobody ran the installer has no guard, and `git push --no-verify` skips it.
- It checks added lines only. Content that is already in the remote's history stays there, and removing a line does not remove it from history.
- Binary files are not read. Their paths are still checked against `private-paths`.
- Pattern matching is literal: a private name that is split, encoded or misspelled is not caught, and a built-in shape can match harmless text (then use the exception above).
- The identity check reads e-mail addresses only, not names.
