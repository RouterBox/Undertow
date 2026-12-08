#!/bin/sh
# undertow-pre-push-guard
#
# Refuses a push whose new commits or annotated tags carry content that should
# not be published: paths under a user folder, UUID-shaped ids, session links,
# secret shapes, and whatever this clone lists in its local, untracked files
# (paths, patterns, e-mail addresses). Nothing in this script is specific to
# one person, organisation or host; that belongs in the local files. See
# docs/PUSH_GUARD.md. Install with: sh scripts/install-hooks.sh
#
# git runs it as: pre-push <remote name> <remote url>, with one line per pushed
# ref on stdin: <local ref> <local sha> <remote ref> <remote sha>.
#
# It fails closed: when a git or grep command fails, the push is refused.
# Needs only git, grep, sed, sort, tr and the shell.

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
load_list private-emails

# A remote is private only when its URL is listed, exactly, in private-remotes.
# Every other push is checked, whatever the remote is called.
is_private_url() {
  [ -s "$tmp/private-remotes" ] && grep -q -F -x -e "$1" "$tmp/private-remotes"
}
if is_private_url "$remote_url"; then exit 0; fi

# --- Which commits are new to the remote -----------------------------------

# The commits checked for a pushed ref are those reachable from the pushed sha
# that are not reachable from the ref's current remote sha (when the ref
# exists) and are not yet on a remote-tracking ref of the remote being pushed
# to. The second part matters for an existing ref too: a branch rebased onto a
# newer upstream and pushed again has, since its old tip, every upstream commit
# the old tip lacked, and this remote already has those. Only the remote being
# pushed to counts: a commit that some other remote has, private or not, is new
# to this one. A configured remote is the one being pushed to when the URL of
# this push is its only URL, for fetching and for pushing; with separate fetch
# and push URLs its tracking refs may describe another repository, so they are
# not used. The tracking refs are trusted as the record of what this remote
# already has; see docs/PUSH_GUARD.md.
remotes=$(git remote) || refuse 'git remote failed'
exclude=
for r in $remotes; do
  fetch_urls=$(git remote get-url --all "$r" 2>/dev/null) || refuse "cannot read the URL of remote $r"
  push_urls=$(git remote get-url --push --all "$r" 2>/dev/null) || refuse "cannot read the URL of remote $r"
  if [ "$fetch_urls" = "$remote_url" ] && [ "$push_urls" = "$remote_url" ]; then
    exclude="$exclude --remotes=$r"
  fi
done

: > "$tmp/commits.raw"
: > "$tmp/tags.raw"
cat > "$tmp/refs" || refuse 'cannot read the list of pushed refs'
while read -r lref lsha rref rsha <&3; do
  [ -n "$lsha" ] || continue
  [ "$lsha" = "$zero" ] && continue          # a deleted ref publishes nothing
  # An annotated tag is an object of its own, with its own message. Follow a
  # tag of a tag down to what it finally names.
  obj=$lsha
  while [ "$(git cat-file -t "$obj" 2>/dev/null)" = tag ]; do
    printf '%s\n' "$obj" >> "$tmp/tags.raw"
    obj=$(git cat-file tag "$obj" 2>/dev/null | sed -n '1s/^object //p')
  done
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
sort -u "$tmp/tags.raw" > "$tmp/tags" || refuse 'sort failed'

# --- Collect what each commit adds -----------------------------------------

# records: one line per piece of text to search,
#   <where it is><TAB><text>
# for every added line, commit or tag message line, changed file path and line
# of a changed binary file. hits: one line per problem found, ready to print.
: > "$tmp/records"
: > "$tmp/hits"
allow=",$(printf '%s' "${UNDERTOW_GUARD_ALLOW:-}" | sed 's/[[:space:]]//g'),"

# check_email <short hash or tag> <author|committer|tagger> <address>
# The address is refused when it matches a line of the local private-emails
# file (extended regular expressions, matched without regard to case). Without
# that file no address is refused.
check_email() {
  [ -s "$tmp/private-emails" ] || return 0
  printf '%s\n' "$3" | grep -q -i -E -f "$tmp/private-emails"
  case $? in
    0) printf '  %s %s e-mail matches the local private-emails list: %s\n' "$1" "$2" "$3" >> "$tmp/hits" ;;
    1) ;;
    *) refuse 'the e-mail check failed (is every line of private-emails a valid extended regular expression?)' ;;
  esac
}

# Annotated tags: the tagger e-mail and the message.
while read -r tag <&3; do
  case $allow in
    *",$tag,"*)
      say "tag object $tag not checked: listed in UNDERTOW_GUARD_ALLOW"
      continue ;;
  esac
  git cat-file tag "$tag" > "$tmp/meta" 2>/dev/null || refuse "cannot read tag object $tag"
  n=0
  tagname=$tag
  while IFS= read -r line || [ -n "$line" ]; do
    if [ "$n" -gt 0 ]; then
      printf 'tag %s (tag message):%s%s%s\n' "$tagname" "$n" "$tab" "$line" >> "$tmp/records"
      n=$((n + 1))
      continue
    fi
    case $line in
      '') n=1 ;;
      'tag '*) tagname=${line#tag } ;;
      'tagger '*'<'*'>'*)
        addr=${line#*<}
        check_email "tag $tagname" tagger "${addr%%>*}" ;;
    esac
  done < "$tmp/meta"
done 3< "$tmp/tags"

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
      2) check_email "$short" author "$line" ;;
      3) check_email "$short" committer "$line" ;;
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

  # File paths, binary files included. A merge is searched for the paths that
  # differ from all its parents, like its lines below.
  own=$tmp/names
  if [ "$parents" -gt 1 ]; then
    own=$tmp/names.own
    git -c core.quotePath=false diff-tree --no-commit-id --name-only -r -c \
        --no-renames --diff-filter=d "$commit" > "$own" 2>/dev/null \
      || refuse "cannot list the files of commit $commit"
  fi
  while IFS= read -r path; do
    printf '%s %s (file path)%s%s\n' "$short" "$path" "$tab" "$path" >> "$tmp/records"
  done < "$own"

  # Added lines. With -U0 a diff holds file headers, hunk headers and changed
  # lines. Each changed line starts with one marker column per parent (one for
  # an ordinary commit; a merge shows only what differs from all its parents).
  # A line is added when its markers hold a "+" and no "-".
  file=
  ln=0
  header=1
  binary=0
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
      case $line in
        '+++ b/'*) file=${line#+++ b/} ;;
        'Binary files '*) binary=1 ;;
      esac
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

  # Files git does not diff as text (binary content, UTF-16 text, files with
  # the -diff attribute) have no added lines above. Their whole new content is
  # searched instead, with NUL bytes dropped so that UTF-16 text reads as text.
  if [ "$binary" = 1 ]; then
    git -c core.quotePath=false diff-tree --no-commit-id --numstat -r -c --root \
        --no-renames --diff-filter=d "$commit" > "$tmp/numstat" 2>/dev/null \
      || refuse "cannot list the binary files of commit $commit"
    sed -n "s/^-$tab-$tab//p" "$tmp/numstat" > "$tmp/binary.all" || refuse 'sed failed'
    grep -F -x -f "$own" "$tmp/binary.all" > "$tmp/binary"
    [ $? -gt 1 ] && refuse "cannot list the binary files of commit $commit"
    while IFS= read -r path <&4; do
      git cat-file blob "$commit:$path" > "$tmp/blob.raw" 2>/dev/null \
        || refuse "cannot read the binary file $path of commit $commit"
      tr -d '\000' < "$tmp/blob.raw" > "$tmp/blob" || refuse 'tr failed'
      while IFS= read -r line || [ -n "$line" ]; do
        printf '%s %s (binary file)%s%s\n' "$short" "$path" "$tab" "$line" >> "$tmp/records"
      done < "$tmp/blob"
    done 4< "$tmp/binary"
  fi
done 3< "$tmp/commits"

# --- Search what was collected ---------------------------------------------

# The text of each record, without where it is: line n of text is record n.
sed "s/^[^$tab]*$tab//" "$tmp/records" > "$tmp/text" || refuse 'sed failed'

# scan <label> <allow regex or ''> <grep arguments...>
# Every match that the allow regex does not excuse becomes a hit. The allow
# regex is matched against "<record number>:<matched text>".
scan() {
  label=$1
  excuse=$2
  shift 2
  grep -a -n -o -E "$@" "$tmp/text" > "$tmp/matches"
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
    where=$(sed -n "${match%%:*}{s/$tab.*//p;q;}" "$tmp/records") || refuse "the search for $label failed"
    printf '  %s: %s: %s\n' "$where" "$label" "${match#*:}" >> "$tmp/hits"
  done < "$tmp/matches.kept"
}

# A path under a user folder, on Windows (with a drive, either slash, also the
# /c/ and /mnt/c/ spellings), Linux or macOS. Behind a drive the folder is
# matched in any letter case, because Windows paths are often lower-cased
# (c:/users/...). Without a drive only /Users/ and /home/ as macOS and Linux
# spell them match, so a route such as /users/42 does not. The folder name has
# to start with a letter, digit or underscore, so <you>, $USER and %USERNAME%
# never match; the placeholder words in the allow regex are excused.
name='[A-Za-z0-9_][A-Za-z0-9_.-]*'
sep='[\\/]+'
anycase='([Uu][Ss][Ee][Rr][Ss]|[Hh][Oo][Mm][Ee])'
drive="([A-Za-z]:$sep|$sep([Mm][Nn][Tt]$sep)?[A-Za-z]$sep)"
user_path="(^|[^A-Za-z0-9_.-])($drive$anycase|$sep(Users|home))$sep$name"
placeholder='[\\/](YOU|you|username|USERNAME|user|USER|name|NAME)$'
scan 'path under a user folder' "$placeholder" -e "$user_path"

# The same folder as Claude Code spells it in a project directory name, in any
# letter case.
scan 'path under a user folder' '' -e "(^|[^A-Za-z0-9])[A-Za-z]--[Uu][Ss][Ee][Rr][Ss]-$name"

# UUID-shaped ids. Invented ids for tests and docs use the documented form
# 00000000-0000-4000-8000-xxxxxxxxxxxx, which is excused.
hex='[0-9a-fA-F]'
scan 'UUID-shaped id' "^[0-9]+:00000000-0000-4000-8000-$hex{12}\$" \
  -e "$hex{8}-$hex{4}-$hex{4}-$hex{4}-$hex{12}"

scan 'session link' '' -e 'claude\.ai/code/session_[A-Za-z0-9]'

# Secret shapes: prefixes that providers give their keys, followed by enough
# key material that a bare prefix or a short placeholder does not match.
# In order: Anthropic, Google, GitHub (two forms), Slack, any PEM private key,
# AWS access key ids, JSON Web Tokens, sk- keys with a known infix, bare sk-
# keys, Stripe-style sk_/rk_ keys, Perplexity.
edge='(^|[^A-Za-z0-9_-])'
scan 'secret shape' '' \
  -e 'sk-ant-[A-Za-z0-9]' \
  -e '(^|[^A-Za-z0-9+/])AIza[0-9A-Za-z_-]{35}' \
  -e 'gh[pousr]_[A-Za-z0-9]{20}' \
  -e 'github_pat_[A-Za-z0-9_]{20}' \
  -e 'xox[a-z]-[A-Za-z0-9-]{10}' \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY' \
  -e '(^|[^A-Za-z0-9+/])A[KS]IA[0-9A-Z]{16}([^A-Za-z0-9+/=]|$)' \
  -e 'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' \
  -e "${edge}sk-(proj|svcacct|admin|or-v1)-[A-Za-z0-9_-]{32,}" \
  -e "${edge}sk-[A-Za-z0-9]{32,}" \
  -e "${edge}[sr]k_(live|test)_[A-Za-z0-9]{20,}" \
  -e "${edge}pplx-[A-Za-z0-9]{32,}"

# A database URL with a password in it. A password written as a variable or a
# placeholder (${DB_PASS}, <password>, {password}) never matches; the stock
# words in the allow regex are excused.
db='(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?|rediss?|amqps?|mssql|sqlserver|neo4j(\+s(sc)?)?|bolt(\+s(sc)?)?)'
stock='(password|Password|PASSWORD|passwd|pass|PASS|pwd|secret|changeme|example|test|user|username|root|admin|guest|postgres|mysql|redis|neo4j|x{3,}|\*+|\.+|%s)'
scan 'secret shape' ":$stock@\$" -e "$db://[^/:@[:space:]]*:[^/@[:space:]<>{}\$]+@"

# This clone's own patterns (extended regular expressions, matched without
# regard to case), searched like the shapes above: in added lines, messages,
# file paths and binary files. Only the matched text is printed, never the
# patterns.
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
