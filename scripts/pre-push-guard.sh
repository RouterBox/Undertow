#!/bin/sh
# undertow-pre-push-guard
#
# Refuses a push whose new commits carry content that should not be published:
# paths under a user folder, UUID-shaped ids, session links, secret shapes,
# an author or committer e-mail that is not a GitHub no-reply address, and
# whatever this clone lists in its local, untracked files. See
# docs/PUSH_GUARD.md. Install with: sh scripts/install-hooks.sh
#
# git runs it as: pre-push <remote name> <remote url>, with one line per pushed
# ref on stdin: <local ref> <local sha> <remote ref> <remote sha>.
#
# It fails closed: when a git or grep command fails, the push is refused.
# Needs only git, grep, sed, sort and the shell.

LC_ALL=C
export LC_ALL
umask 077

remote_name=${1:-}
remote_url=${2:-$remote_name}
zero=0000000000000000000000000000000000000000
tab=$(printf '\t')

say() { printf 'pre-push guard: %s\n' "$*" >&2; }
refuse() {
  say "$*"
  say 'push refused (the guard fails closed). See docs/PUSH_GUARD.md.'
  exit 1
}

tmp=${TMPDIR:-/tmp}/undertow-push-guard.$$
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp" 2>/dev/null || { tmp=; refuse 'cannot create a temporary directory'; }

common=$(git rev-parse --git-common-dir 2>/dev/null) || refuse 'not inside a git repository'
hooks=$common/hooks

# Local, untracked lists. A missing file is an empty list. Comment lines (#),
# blank lines and trailing whitespace (CR included) are dropped.
load_list() {
  if [ -f "$hooks/$1" ]; then
    sed -e 's/[[:space:]]*$//' -e '/^[[:space:]]*#/d' -e '/^$/d' "$hooks/$1" > "$tmp/$1" \
      || refuse "cannot read the local file $1"
  else
    : > "$tmp/$1"
  fi
}
load_list private-remotes
load_list private-paths
load_list private-patterns

# A remote is private only when its URL is listed, exactly, in private-remotes.
# Every other push is checked, whatever the remote is called.
is_private_url() {
  [ -s "$tmp/private-remotes" ] && grep -q -F -x -e "$1" "$tmp/private-remotes"
}
if is_private_url "$remote_url"; then exit 0; fi

# --- Which commits are new to the remote -----------------------------------

# The commits checked for a pushed ref are those reachable from the pushed sha
# that are not reachable from the ref's current remote sha (when the ref
# exists) and are not yet on a remote-tracking ref of a checked (non-private)
# remote. The second part matters for an existing ref too: a branch rebased
# onto a newer upstream and pushed again has, since its old tip, every upstream
# commit the old tip lacked, and those are already public. Refs of a private
# remote do not count: a commit that only a private remote has is new to this
# one. The tracking refs are trusted as the record of what is already public;
# see docs/PUSH_GUARD.md.
remotes=$(git remote) || refuse 'git remote failed'
exclude=
for r in $remotes; do
  u=$(git remote get-url --push "$r" 2>/dev/null) || refuse "cannot read the URL of remote $r"
  is_private_url "$u" || exclude="$exclude --remotes=$r"
done

: > "$tmp/commits.raw"
cat > "$tmp/refs" || refuse 'cannot read the list of pushed refs'
while read -r lref lsha rref rsha <&3; do
  [ -n "$lsha" ] || continue
  [ "$lsha" = "$zero" ] && continue          # a deleted ref publishes nothing
  if [ "$rsha" = "$zero" ]; then
    # shellcheck disable=SC2086
    git rev-list "$lsha" --not $exclude >> "$tmp/commits.raw" 2>/dev/null \
      || refuse "cannot list the commits of $lref"
  else
    # The remote's commit has to be here to be excluded; never guess without it.
    git cat-file -e "$rsha^{commit}" 2>/dev/null \
      || refuse "cannot list the commits of $lref since the remote's $rsha (fetch first?)"
    # shellcheck disable=SC2086
    git rev-list "$lsha" --not "$rsha" $exclude >> "$tmp/commits.raw" 2>/dev/null \
      || refuse "cannot list the commits of $lref since the remote's $rsha (fetch first?)"
  fi
done 3< "$tmp/refs"
sort -u "$tmp/commits.raw" > "$tmp/commits" || refuse 'sort failed'

# --- Collect what each commit adds -----------------------------------------

# records: one line per added line and per commit-message line,
#   <short hash> <file>:<line number><TAB><text>
# hits: one line per problem found, ready to print.
: > "$tmp/records"
: > "$tmp/hits"
allow=",$(printf '%s' "${UNDERTOW_GUARD_ALLOW:-}" | sed 's/[[:space:]]//g'),"

while read -r commit <&3; do
  case $allow in
    *",$commit,"*)
      say "commit $commit not checked: listed in UNDERTOW_GUARD_ALLOW"
      continue ;;
  esac

  git log -1 --format='%h%n%ae%n%ce%n%P%n%B' "$commit" > "$tmp/meta" 2>/dev/null \
    || refuse "cannot read commit $commit"
  git -c core.quotePath=false show --format= --no-color --no-ext-diff --no-textconv \
      --no-renames --src-prefix=a/ --dst-prefix=b/ -U0 "$commit" > "$tmp/diff" 2>/dev/null \
    || refuse "cannot read the diff of commit $commit"
  git -c core.quotePath=false diff-tree --no-commit-id --name-only -r -m --root \
      --no-renames --diff-filter=d "$commit" > "$tmp/names" 2>/dev/null \
    || refuse "cannot list the files of commit $commit"

  # Identity and message. Lines: short hash, author e-mail, committer e-mail,
  # parents, then the message.
  n=0
  short=
  parents=1
  while IFS= read -r line; do
    n=$((n + 1))
    case $n in
      1) short=$line ;;
      2|3)
        if [ "$n" = 2 ]; then who=author; else who=committer; fi
        case $line in
          *@users.noreply.github.com|noreply@github.com) ;;
          *) printf '  %s %s e-mail is not a GitHub no-reply address: %s\n' "$short" "$who" "$line" >> "$tmp/hits" ;;
        esac ;;
      4)
        # shellcheck disable=SC2086
        set -- $line
        [ $# -gt 1 ] && parents=$# ;;
      *) printf '%s (commit message):%s%s%s\n' "$short" "$((n - 4))" "$tab" "$line" >> "$tmp/records" ;;
    esac
  done < "$tmp/meta"
  [ -n "$short" ] || refuse "cannot read commit $commit"

  # Private paths: a line is an exact path, or a directory when it ends in "/".
  # A commit that only deletes the path is fine (--diff-filter=d above).
  if [ -s "$tmp/private-paths" ]; then
    while IFS= read -r path; do
      while IFS= read -r rule; do
        case $rule in
          */) case $path in "$rule"*) printf '  %s private path: %s\n' "$short" "$path" >> "$tmp/hits" ;; esac ;;
          *) [ "$path" = "$rule" ] && printf '  %s private path: %s\n' "$short" "$path" >> "$tmp/hits" ;;
        esac
      done < "$tmp/private-paths"
    done < "$tmp/names"
  fi

  # Added lines. With -U0 a diff holds file headers, hunk headers and changed
  # lines. Each changed line starts with one marker column per parent (one for
  # an ordinary commit; a merge shows only what differs from all its parents).
  # A line is added when its markers hold a "+" and no "-".
  file=
  ln=0
  header=1
  while IFS= read -r line; do
    case $line in
      'diff --git '*|'diff --cc '*|'diff --combined '*) header=1; file=; continue ;;
      '@@'*)
        header=0
        ln=${line#*+}
        ln=${ln%% *}
        ln=${ln%%,*}
        case $ln in ''|*[!0-9]*) refuse "cannot parse the diff of commit $commit" ;; esac
        continue ;;
    esac
    if [ "$header" = 1 ]; then
      case $line in '+++ b/'*) file=${line#+++ b/} ;; esac
      continue
    fi
    rest=$line
    marks=
    i=0
    while [ "$i" -lt "$parents" ]; do
      marks=$marks${rest%"${rest#?}"}
      rest=${rest#?}
      i=$((i + 1))
    done
    case $marks in
      '\'*|*-*) ;;
      *+*)
        printf '%s %s:%s%s%s\n' "$short" "$file" "$ln" "$tab" "$rest" >> "$tmp/records"
        ln=$((ln + 1)) ;;
      *) ln=$((ln + 1)) ;;
    esac
  done < "$tmp/diff"
done 3< "$tmp/commits"

# --- Search what was collected ---------------------------------------------

# scan <label> <allow regex or ''> <grep arguments...>
# Every match that the allow regex does not excuse becomes a hit. The allow
# regex is matched against "<record number>:<matched text>".
scan() {
  label=$1
  excuse=$2
  shift 2
  grep -a -n -o -E "$@" "$tmp/records" > "$tmp/matches"
  status=$?
  [ "$status" -gt 1 ] && refuse "the search for $label failed (is every line of the local pattern file a valid extended regular expression?)"
  [ "$status" -eq 1 ] && return 0
  if [ -n "$excuse" ]; then
    grep -a -v -E -e "$excuse" "$tmp/matches" > "$tmp/matches.kept"
    [ $? -gt 1 ] && refuse "the search for $label failed"
  else
    cat "$tmp/matches" > "$tmp/matches.kept" || refuse "the search for $label failed"
  fi
  while IFS= read -r match; do
    where=$(sed -n "${match%%:*}s/$tab.*//p" "$tmp/records") || refuse "the search for $label failed"
    printf '  %s: %s: %s\n' "$where" "$label" "${match#*:}" >> "$tmp/hits"
  done < "$tmp/matches.kept"
}

# A path under a user folder, on Windows (with a drive, either slash, also the
# /c/ and /mnt/c/ spellings), Linux or macOS. The folder name has to start with
# a letter, digit or underscore, so <you>, $USER and %USERNAME% never match;
# the placeholder words in the allow regex are excused.
name='[A-Za-z0-9_][A-Za-z0-9_.-]*'
user_path="(^|[^A-Za-z0-9_.-])([A-Za-z]:)?[\\\\/]+((mnt[\\\\/]+)?[A-Za-z][\\\\/]+)?(Users|home)[\\\\/]+$name"
placeholder='[\\/](YOU|you|username|USERNAME|user|USER|name|NAME)$'
scan 'path under a user folder' "$placeholder" -e "$user_path"

# The same folder as Claude Code spells it in a project directory name.
scan 'path under a user folder' '' -e "(^|[^A-Za-z0-9])[A-Za-z]--Users-$name"

# UUID-shaped ids. Invented ids for tests and docs use the documented form
# 00000000-0000-4000-8000-xxxxxxxxxxxx, which is excused.
hex='[0-9a-fA-F]'
scan 'UUID-shaped id' "^[0-9]+:00000000-0000-4000-8000-$hex{12}\$" \
  -e "$hex{8}-$hex{4}-$hex{4}-$hex{4}-$hex{12}"

scan 'session link' '' -e 'claude\.ai/code/session_[A-Za-z0-9]'

scan 'secret shape' '' \
  -e 'sk-ant-[A-Za-z0-9]' \
  -e '(^|[^A-Za-z0-9+/])AIza[0-9A-Za-z_-]{35}' \
  -e 'ghp_[A-Za-z0-9]{20}' \
  -e 'github_pat_[A-Za-z0-9_]{20}' \
  -e 'xox[baprs]-[A-Za-z0-9-]{10}' \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY'

# This clone's own patterns (extended regular expressions, matched without
# regard to case). Only the matched text is printed, never the patterns.
if [ -s "$tmp/private-patterns" ]; then
  scan 'private pattern' '' -i -f "$tmp/private-patterns"
fi

if [ -s "$tmp/hits" ]; then
  say "refusing to push to $remote_name:"
  cat "$tmp/hits" >&2
  say 'fix the commits (amend or rebase), or see docs/PUSH_GUARD.md for a reviewed exception.'
  exit 1
fi
exit 0
