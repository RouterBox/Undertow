#!/bin/sh
# undertow-pre-push-guard
#
# Refuses a push whose new commits, annotated tags or ref names carry content
# that should not be published: paths under a user folder, session ids and
# links, secret shapes, and whatever this clone lists in its local, untracked
# files (paths, patterns, e-mail addresses). Nothing in this script is specific
# to one person, organisation or host; that belongs in the local files.
# See docs/PUSH_GUARD.md. Install with: sh scripts/install-hooks.sh
#
# git runs it as: pre-push <remote name> <remote url>, with one line per pushed
# ref on stdin: <local ref> <local sha> <remote ref> <remote sha>.
#
# It fails closed: when a git, grep, sed or awk command fails, the push is
# refused. Needs git, grep, sed, awk, sort, tr, cat, mkdir, rm and the shell.
#
# Every git command below names the output it wants, so that the reader's own
# git configuration (log.showSignature, log.showRoot, diff.external, colours,
# prefixes, rename detection, output encoding) cannot change what is read.
# Replacement refs are switched off and a grafts file is refused, so the
# commits read are the commits pushed.

LC_ALL=C
export LC_ALL
GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_REPLACE_OBJECTS
umask 077

remote_name=${1:-}
remote_url=${2:-$remote_name}
tab=$(printf '\t')
nl='
'

say() { printf 'pre-push guard: %s\n' "$*" >&2; }
refuse() {
  say "$*"
  say 'push refused (the guard fails closed). See docs/PUSH_GUARD.md.'
  exit 1
}

# A directory of its own, with a name that a leftover of an earlier run cannot
# have. A signal ends the script through the EXIT trap, in every shell.
tmp=
trap '[ -n "$tmp" ] && rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
rnd=$(awk 'BEGIN { srand(); printf "%d", rand() * 1000000000 }') || refuse 'awk failed'
dir=${TMPDIR:-/tmp}/undertow-push-guard.$$.$rnd
mkdir "$dir" 2>/dev/null || refuse "cannot create the temporary directory $dir (remove it if it is a leftover)"
tmp=$dir

common=$(git rev-parse --git-common-dir 2>/dev/null) || refuse 'not inside a git repository'
hooks=$common/hooks

cat > "$tmp/refs" || refuse "cannot write to $tmp (is the disk full?)"

# pass: the guard has nothing against this push. A pre-push hook that was
# there before the guard was installed (kept as pre-push.before-guard) is run
# now, with the same arguments and the same input, and decides the rest.
pass() {
  if [ -x "$hooks/pre-push.before-guard" ]; then
    "$hooks/pre-push.before-guard" "$@" < "$tmp/refs"
    status=$?
    if [ "$status" -ne 0 ]; then
      say "the earlier pre-push hook ($hooks/pre-push.before-guard) failed"
      exit "$status"
    fi
  elif [ -e "$hooks/pre-push.before-guard" ]; then
    say "the earlier pre-push hook ($hooks/pre-push.before-guard) was ignored because it is not executable (chmod +x it to run it)"
  fi
  exit 0
}

# Local, untracked lists. A missing file is an empty list. A leading byte-order
# mark, comment lines (#), blank lines and trailing whitespace (CR included)
# are dropped. A file with NUL bytes (UTF-16) cannot be read as patterns.
bom=$(printf '\357\273\277')
load_list() {
  if [ -f "$hooks/$1" ]; then
    [ -z "$(tr -cd '\000' < "$hooks/$1" | tr '\000' x)" ] \
      || refuse "the local file $hooks/$1 holds NUL bytes (is it saved as UTF-16?); save it as UTF-8"
    sed -e "1s/^$bom//" -e 's/[[:space:]]*$//' -e '/^[[:space:]]*#/d' -e '/^$/d' "$hooks/$1" > "$tmp/$1" \
      || refuse "cannot read the local file $hooks/$1"
  else
    : > "$tmp/$1"
  fi
}
load_list private-remotes
load_list public-remotes
load_list private-paths
load_list private-patterns
load_list private-emails
load_list guard-allow

# A remote is private only when its URL is listed, exactly, in private-remotes.
# Every other push is checked, whatever the remote is called.
if [ -s "$tmp/private-remotes" ] && grep -q -F -x -e "$remote_url" "$tmp/private-remotes"; then
  pass "$@"
fi

# A grafts file changes which commits git walks. It is not read here at all.
[ -s "$common/info/grafts" ] \
  && refuse "this repository has a grafts file ($common/info/grafts); convert it with git replace --convert-graft-file"

# --- What is pushed ---------------------------------------------------------

# pushes: one line per ref that is created or updated and names a commit (a
# deleted ref publishes nothing). objects: one line "<sha> <remote ref>" per
# pushed ref that names a blob or a tree instead. refrecords: one line per
# pushed ref name, <where it is><TAB><name>.
: > "$tmp/pushes"
: > "$tmp/objects"
: > "$tmp/refrecords"
: > "$tmp/tags.raw"
while read -r lref lsha rref rsha <&3; do
  [ -n "$lsha" ] || continue
  case $lsha in *[!0]*) ;; *) continue ;; esac
  printf '%s (ref name)%s%s\n' "$rref" "$tab" "$rref" >> "$tmp/refrecords" || refuse "cannot write to $tmp"
  # An annotated tag is an object of its own, with its own message. Follow a
  # tag of a tag down to what it finally names.
  obj=$lsha
  type=$(git cat-file -t "$obj" 2>/dev/null) || refuse "cannot read the pushed object $obj"
  while [ "$type" = tag ]; do
    printf '%s\n' "$obj" >> "$tmp/tags.raw" || refuse "cannot write to $tmp"
    obj=$(git cat-file tag "$obj" 2>/dev/null | sed -n '1s/^object //p')
    type=$(git cat-file -t "$obj" 2>/dev/null) || refuse "cannot read the object tag $lref names"
  done
  case $type in
    commit) printf '%s %s %s %s\n' "$lref" "$lsha" "$rref" "$rsha" >> "$tmp/pushes" || refuse "cannot write to $tmp" ;;
    blob|tree) printf '%s %s\n' "$obj" "$rref" >> "$tmp/objects" || refuse "cannot write to $tmp" ;;
    *) refuse "$rref names a $type object, which the guard cannot read" ;;
  esac
done 3< "$tmp/refs"
[ -s "$tmp/pushes" ] || [ -s "$tmp/objects" ] || pass "$@"

# --- Which commits are new to the remote -----------------------------------

# The commits checked for a pushed ref are those reachable from the pushed sha
# that are not reachable from the ref's current remote sha (when the ref
# exists) and are not yet on a remote-tracking ref that counts. The second part
# matters for an existing ref too: a branch rebased onto a newer upstream and
# pushed again has, since its old tip, every upstream commit the old tip
# lacked, and the remote already has those.
#
# The tracking refs of a configured remote count when
#   - it is the remote being pushed to: git names it as the first argument, or
#     it is pushed to by a URL that is this remote's push URL as git itself
#     resolves it (insteadOf and pushInsteadOf rewriting included). A remote
#     with an explicit pushurl, or with several push URLs, is left out: its
#     tracking refs may describe a repository other than the one pushed to.
#     It is also left out when the remote says a pushed branch does not exist
#     while this clone has a tracking ref for it: then the tracking refs
#     describe some other repository (the remote's URL was changed), or are
#     out of date;
#   - or its fetch URL is listed in the local public-remotes file: what such a
#     remote has is taken as published, for a push to any remote.
# A commit that only some other remote has is new to this one. The tracking
# refs are trusted as the record of what a remote has; see docs/PUSH_GUARD.md.
git remote > "$tmp/remotes" || refuse 'git remote failed'
: > "$tmp/counted"
untrusted=
while read -r r <&3; do
  push_urls=$(git remote get-url --push --all "$r" 2>/dev/null) || refuse "cannot read the URL of remote $r"
  same=0
  case $push_urls in
    *"$nl"*) ;;
    *)
      if [ -z "$(git config --get-all "remote.$r.pushurl" 2>/dev/null)" ]; then
        if [ "$r" = "$remote_name" ] || [ "$push_urls" = "$remote_url" ]; then same=1; fi
      fi ;;
  esac
  if [ "$same" = 1 ]; then
    while read -r lref lsha rref rsha <&4; do
      case $rsha in *[!0]*) continue ;; esac
      case $rref in refs/heads/*) ;; *) continue ;; esac
      if git rev-parse -q --verify "refs/remotes/$r/${rref#refs/heads/}" > /dev/null 2>&1; then
        say "$r has no ${rref#refs/heads/}, but this clone has a tracking ref for it: the tracking refs of $r are not trusted for this push (git fetch --prune $r brings them up to date)"
        untrusted=$r
        same=0
        break
      fi
    done 4< "$tmp/pushes"
  fi
  if [ "$same" = 0 ] && [ -s "$tmp/public-remotes" ]; then
    fetch_url=$(git remote get-url "$r" 2>/dev/null) || refuse "cannot read the URL of remote $r"
    grep -q -F -x -e "$fetch_url" "$tmp/public-remotes" && same=1
  fi
  if [ "$same" = 1 ]; then
    printf '%s\n' "$r" >> "$tmp/counted" || refuse "cannot write to $tmp"
  fi
done 3< "$tmp/remotes"

# exclude: "^<sha>" for every tracking ref of a remote that counts. A tracking
# ref belongs to the remote with the longest name that fits, so with remotes
# "a" and "a/b", refs/remotes/a/b/main belongs to "a/b" only.
git for-each-ref --format='%(objectname) %(refname)' refs/remotes > "$tmp/remote-refs" \
  || refuse 'cannot list the remote-tracking refs'
awk '
  mode == 1 { remote[$0] = 1; next }
  mode == 2 { counted[$0] = 1; next }
  {
    ref = substr($2, 14)                       # after "refs/remotes/"
    best = ""
    for (r in remote) if (index(ref, r "/") == 1 && length(r) > length(best)) best = r
    if (best in counted) print "^" $1
  }
' mode=1 "$tmp/remotes" mode=2 "$tmp/counted" mode=3 "$tmp/remote-refs" > "$tmp/exclude" \
  || refuse 'cannot list the remote-tracking refs'

: > "$tmp/commits.raw"
while read -r lref lsha rref rsha <&3; do
  printf '%s\n' "$lsha" > "$tmp/revs" || refuse "cannot write to $tmp"
  case $rsha in
    *[!0]*)
      # The remote's commit has to be here to be excluded; never guess without it.
      git cat-file -e "$rsha^{commit}" 2>/dev/null \
        || refuse "cannot list the commits of $lref since the remote's $rsha (fetch first?)"
      printf '^%s\n' "$rsha" >> "$tmp/revs" || refuse "cannot write to $tmp" ;;
  esac
  cat "$tmp/exclude" >> "$tmp/revs" || refuse "cannot write to $tmp"
  git rev-list --stdin < "$tmp/revs" >> "$tmp/commits.raw" 2>/dev/null \
    || refuse "cannot list the commits of $lref"
done 3< "$tmp/pushes"
sort -u "$tmp/commits.raw" > "$tmp/commits.all" || refuse 'sort failed'
sort -u "$tmp/tags.raw" > "$tmp/tags.all" || refuse 'sort failed'

# The reviewed exception: commits and tag objects named by their full hash.
printf '%s\n' "${UNDERTOW_GUARD_ALLOW:-}" | tr ',' '\n' | sed -e 's/[[:space:]]//g' -e '/^$/d' > "$tmp/allow" \
  || refuse 'cannot read UNDERTOW_GUARD_ALLOW'
for kind in commits tags; do
  if [ -s "$tmp/allow" ]; then
    grep -v -x -F -f "$tmp/allow" "$tmp/$kind.all" > "$tmp/$kind"
    [ $? -gt 1 ] && refuse 'grep failed'
    grep -x -F -f "$tmp/allow" "$tmp/$kind.all" > "$tmp/skipped"
    [ $? -gt 1 ] && refuse 'grep failed'
    while read -r sha <&3; do
      case $kind in
        commits) say "commit $sha not checked: listed in UNDERTOW_GUARD_ALLOW" ;;
        tags) say "tag object $sha not checked: listed in UNDERTOW_GUARD_ALLOW" ;;
      esac
    done 3< "$tmp/skipped"
  else
    cat "$tmp/$kind.all" > "$tmp/$kind" || refuse "cannot write to $tmp"
  fi
done

# --- Collect what each commit adds -----------------------------------------

# records: one line per piece of text to search,
#   <where it is><TAB><text>
# for every added line, commit or tag message line, changed file path and line
# of a changed binary file. emails: the same for every address to check.
# hits: one line per problem found, ready to print.
: > "$tmp/records"
: > "$tmp/emails"
: > "$tmp/hits"

# Annotated tags: the tagger e-mail and the message.
while read -r tag <&3; do
  git cat-file tag "$tag" > "$tmp/meta" 2>/dev/null || refuse "cannot read tag object $tag"
  awk -v tab="$tab" '
    body { print "tag " name " (tag message):" ++n tab $0; next }
    $0 == "" { body = 1; next }
    /^tag / { name = substr($0, 5); next }
    /^tagger .*<.*>/ {
      a = $0; sub(/^[^<]*</, "", a); sub(/>.*$/, "", a)
      print "tag " name " tagger e-mail" tab a > "/dev/stderr"
    }
  ' "$tmp/meta" >> "$tmp/records" 2>> "$tmp/emails" || refuse "cannot read tag object $tag"
done 3< "$tmp/tags"

# A ref that names a blob or a tree (a tag can) publishes that content with no
# commit around it. A blob is searched whole; a tree, every path and blob in
# it. NUL bytes are dropped, as for binary files below, and all rules apply.
while read -r obj rref <&3; do
  if [ "$(git cat-file -t "$obj")" = blob ]; then
    printf '%s %s\n' "$obj" "$rref (pushed blob)" > "$tmp/blobs" || refuse "cannot write to $tmp"
  else
    git -c core.quotePath=false ls-tree -r --full-tree "$obj" > "$tmp/out" 2>/dev/null \
      || refuse "cannot read the tree $rref names"
    RREF=$rref awk -v tab="$tab" '
      {
        i = index($0, tab); split(substr($0, 1, i - 1), f, " "); p = substr($0, i + 1)
        print ENVIRON["RREF"] " " p " (file path)" tab p > "/dev/stderr"
        if (f[2] == "blob") print f[3] " " ENVIRON["RREF"] " " p " (pushed tree)"
      }
    ' "$tmp/out" > "$tmp/blobs" 2>> "$tmp/records" || refuse "cannot read the tree $rref names"
  fi
  while read -r blob where <&4; do
    git cat-file blob "$blob" > "$tmp/blob" 2>/dev/null || refuse "cannot read $where"
    tr -d '\000' < "$tmp/blob" | WHERE=$where awk -v tab="$tab" \
      '{ print ENVIRON["WHERE"] tab $0 }' >> "$tmp/records" || refuse "cannot read $where"
  done 4< "$tmp/blobs"
done 3< "$tmp/objects"

# The commits are read in a few git calls for all of them. In each output a
# commit starts at a line "<mark> <full hash>"; the mark cannot be guessed, so
# no file name or message line passes for one. Each reader counts the commits
# it saw and fails when one is missing.
mark=undertow-guard-$$-$rnd
count=$(grep -c . "$tmp/commits")
[ -n "$count" ] || refuse 'grep failed'

if [ "$count" -gt 0 ]; then
  # Identity and message: author e-mail, committer e-mail, then the message.
  # Every address on a trailer-shaped line of the message ("Signed-off-by:",
  # "Cc:" and the like), in angle brackets or bare, is checked like the author's.
  git log --no-walk=unsorted --stdin --no-show-signature --no-color --no-notes --no-patch \
      --encoding=UTF-8 --format="$mark %H%n%ae%n%ce%n%B" < "$tmp/commits" > "$tmp/meta" 2>/dev/null \
    || refuse 'cannot read the pushed commits'
  awk -v tab="$tab" -v mark="$mark " -v expect="$count" '
    index($0, mark) == 1 { h = substr($0, length(mark) + 1); n = 0; seen++; next }
    h == "" { next }
    { n++ }
    n == 1 { print h " author e-mail" tab $0 > "/dev/stderr"; next }
    n == 2 { print h " committer e-mail" tab $0 > "/dev/stderr"; next }
    {
      print h " (commit message):" (n - 2) tab $0
      if ($0 ~ /^[A-Za-z][A-Za-z0-9-]*:/) {
        rest = $0
        while (match(rest, /[A-Za-z0-9._%+-]+@[A-Za-z0-9._-]+/)) {
          print h " (commit message):" (n - 2) " trailer e-mail" tab substr(rest, RSTART, RLENGTH) > "/dev/stderr"
          rest = substr(rest, RSTART + RLENGTH)
        }
      }
    }
    END { if (seen != expect) exit 3 }
  ' "$tmp/meta" >> "$tmp/records" 2>> "$tmp/emails" || refuse 'cannot read the pushed commits'

  # Changed paths, binary files included. names.all: every path that differs
  # from any parent, for the private-paths list. names: for a merge, only the
  # paths that differ from all its parents; these are the ones searched, like
  # the lines of a merge below. A commit that only deletes a path is fine.
  names_awk='
    index($0, mark) == 1 { h = substr($0, length(mark) + 1); if (!(h in got)) { got[h] = 1; seen++ }; next }
    $0 == "" || h == "" { next }
    !((h, $0) in did) { did[h, $0] = 1; print h tab $0 }
    END { if (seen != expect) exit 3 }
  '
  git -c core.quotePath=false diff-tree --stdin --always --encoding=UTF-8 --format="$mark %H" \
      --name-only -r -m --root --no-renames --diff-filter=d < "$tmp/commits" > "$tmp/out" 2>/dev/null \
    || refuse 'cannot list the files of the pushed commits'
  awk -v tab="$tab" -v mark="$mark " -v expect="$count" "$names_awk" "$tmp/out" > "$tmp/names.all" \
    || refuse 'cannot list the files of the pushed commits'
  git -c core.quotePath=false diff-tree --stdin --always --encoding=UTF-8 --format="$mark %H" \
      --name-only -r -c --root --no-renames --diff-filter=d < "$tmp/commits" > "$tmp/out" 2>/dev/null \
    || refuse 'cannot list the files of the pushed commits'
  awk -v tab="$tab" -v mark="$mark " -v expect="$count" "$names_awk" "$tmp/out" > "$tmp/names" \
    || refuse 'cannot list the files of the pushed commits'
  awk -v tab="$tab" '{ i = index($0, tab); p = substr($0, i + 1); print substr($0, 1, i - 1) " " p " (file path)" tab p }' \
    "$tmp/names" >> "$tmp/records" || refuse "cannot write to $tmp"

  # Private paths: a line is an exact path, or a directory when it ends in "/".
  if [ -s "$tmp/private-paths" ]; then
    awk -v tab="$tab" '
      mode == 1 { rule[++rules] = $0; next }
      {
        i = index($0, tab); p = substr($0, i + 1)
        for (k = 1; k <= rules; k++) {
          r = rule[k]
          if (p == r || (substr(r, length(r)) == "/" && index(p, r) == 1)) {
            print "  " substr($0, 1, i - 1) " private path: " p
            break
          }
        }
      }
    ' mode=1 "$tmp/private-paths" mode=2 "$tmp/names.all" >> "$tmp/hits" || refuse 'the private-paths check failed'
  fi

  # Added lines. With -U0 a diff holds file headers, hunk headers and changed
  # lines. A hunk header has one "@" more than the commit has parents, and each
  # changed line starts with one marker column per parent (one for an ordinary
  # commit; a merge shows only what differs from all its parents). A line is
  # added when its markers hold a "+" and no "-". An exact rename (-M100%) is
  # shown as a rename with no content, so a file that only moved is not read
  # again; its new path is searched above. Commits with a file that git does
  # not diff as text are listed in bincommits.
  git -c core.quotePath=false diff-tree --stdin --always --encoding=UTF-8 --format="$mark %H" \
      --root -p --cc -U0 --inter-hunk-context=0 --no-color --no-ext-diff --no-textconv -M100% \
      --submodule=short --src-prefix=a/ --dst-prefix=b/ < "$tmp/commits" > "$tmp/out" 2>/dev/null \
    || refuse 'cannot read the diffs of the pushed commits'
  awk -v tab="$tab" -v mark="$mark " -v expect="$count" '
    # A changed line starts with a marker column, so it never starts with the mark.
    index($0, mark) == 1 { h = substr($0, length(mark) + 1); header = 1; file = ""; seen++; next }
    /^diff --(git|cc|combined) / { header = 1; file = ""; next }
    /^@@/ {
      header = 0
      np = 0
      while (substr($0, np + 1, 1) == "@") np++
      np--
      s = $0
      sub(/^@+ [^+]*\+/, "", s)
      if (np < 1 || s !~ /^[0-9]/) exit 4
      ln = s + 0
      next
    }
    header {
      # git ends the name with a tab when it holds a space, and quotes it
      # when it holds a quote, a backslash or a control character.
      if (index($0, "+++ b/") == 1) { file = substr($0, 7); sub(/\t$/, "", file) }
      else if (index($0, "+++ \"b/") == 1) { file = substr($0, 8); sub(/"$/, "", file) }
      else if (index($0, "Binary files ") == 1) print h > "/dev/stderr"
      next
    }
    {
      m = substr($0, 1, np)
      if (substr(m, 1, 1) == "\\") next          # "\ No newline at end of file"
      if (index(m, "-")) next
      if (index(m, "+")) print h " " file ":" ln tab substr($0, np + 1)
      ln++
    }
    BEGIN { header = 1 }
    END { if (seen != expect) exit 3 }
  ' "$tmp/out" >> "$tmp/records" 2> "$tmp/bincommits" || refuse 'cannot read the diffs of the pushed commits'

  # Files git does not diff as text (binary content, UTF-16 text, files with
  # the -diff attribute) have no added lines above. Their whole new content is
  # searched instead, with NUL bytes dropped so that UTF-16 text reads as text.
  if [ -s "$tmp/bincommits" ]; then
    git -c core.quotePath=false diff-tree --stdin --always --encoding=UTF-8 --format="$mark %H" \
        --numstat -r -c --root -M100% --diff-filter=d < "$tmp/commits" > "$tmp/out" 2>/dev/null \
      || refuse 'cannot list the binary files of the pushed commits'
    awk -v tab="$tab" -v mark="$mark " '
      index($0, mark) == 1 { h = substr($0, length(mark) + 1); next }
      index($0, "-" tab "-" tab) == 1 && h != "" { print h tab substr($0, 5) }
    ' "$tmp/out" > "$tmp/binary.all" || refuse 'cannot list the binary files of the pushed commits'
    grep -F -x -f "$tmp/names" "$tmp/binary.all" > "$tmp/binary"
    [ $? -gt 1 ] && refuse 'cannot list the binary files of the pushed commits'
    while IFS=$tab read -r commit path <&3; do
      git cat-file blob "$commit:$path" > "$tmp/blob" 2>/dev/null \
        || refuse "cannot read the binary file $path of commit $commit"
      tr -d '\000' < "$tmp/blob" | WHERE="$commit $path (binary file)" awk -v tab="$tab" \
        '{ print ENVIRON["WHERE"] tab $0 }' >> "$tmp/records" \
        || refuse "cannot read the binary file $path of commit $commit"
    done 3< "$tmp/binary"
  fi
fi

# --- Search what was collected ---------------------------------------------

# The text of each record, without where it is: line n of text is record n.
# text.nobin is the same with the lines of binary files left empty, for the
# shapes that turn up in binary formats by design.
sed "s/^[^$tab]*$tab//" "$tmp/records" > "$tmp/text" || refuse 'sed failed'
sed -e "/^[^$tab]* (binary file)$tab/s/$tab.*/$tab/" -e "s/^[^$tab]*$tab//" \
  "$tmp/records" > "$tmp/text.nobin" || refuse 'sed failed'
sed "s/^[^$tab]*$tab//" "$tmp/refrecords" > "$tmp/reftext" || refuse 'sed failed'
sed "s/^[^$tab]*$tab//" "$tmp/emails" > "$tmp/emailtext" || refuse 'sed failed'

# The local allow list: a record that matches a line of guard-allow (extended
# regular expressions, letter case kept) is exempt from the built-in rules
# below. It is never exempt from the private patterns and e-mail addresses.
# A line that matches the empty string (x*, a|) would match every line of
# text, so it would exempt everything: such a file refuses the push.
: > "$tmp/allowed"
if [ -s "$tmp/guard-allow" ]; then
  while IFS= read -r line <&3; do
    printf '\n' | grep -q -E -e "$line"
    case $? in
      0) refuse "the line '$line' of $hooks/guard-allow matches an empty line, so it would exempt every line; make it match something" ;;
      1) ;;
      *) refuse "the line '$line' of $hooks/guard-allow is not a valid extended regular expression" ;;
    esac
  done 3< "$tmp/guard-allow"
  grep -a -n -E -f "$tmp/guard-allow" "$tmp/text" > "$tmp/matches"
  [ $? -gt 1 ] && refuse "the search failed (is every line of $hooks/guard-allow a valid extended regular expression?)"
  sed 's/:.*//' "$tmp/matches" > "$tmp/allowed" || refuse 'sed failed'
fi

# scan <label> <grep arguments...>
# Searches $scan_text; every match that is not excused becomes a hit, reported
# with the matching line of $scan_where. A match "<record number>:<matched
# text>" is excused when $excuse (matched without regard to case) or
# $excuse_exact (letter case kept) matches it, when the sed script in $drop
# deletes it, or, with $builtin set, when its record is on the allow list.
# The first $max hits of a search are listed and the rest are counted.
scan_where=$tmp/records
scan_text=$tmp/text
excuse=
excuse_exact=
drop=
builtin=1
max=20
scan() {
  label=$1
  shift
  grep -a -n -o -E "$@" "$scan_text" > "$tmp/matches"
  status=$?
  [ "$status" -gt 1 ] && refuse "the search for $label failed (is every line of the local pattern file a valid extended regular expression?)"
  [ "$status" -eq 1 ] && return 0
  if [ -n "$excuse" ]; then
    grep -a -i -v -E -e "$excuse" "$tmp/matches" > "$tmp/matches.kept"
    [ $? -gt 1 ] && refuse "the search for $label failed"
    cat "$tmp/matches.kept" > "$tmp/matches" || refuse "the search for $label failed"
  fi
  if [ -n "$excuse_exact" ]; then
    grep -a -v -E -e "$excuse_exact" "$tmp/matches" > "$tmp/matches.kept"
    [ $? -gt 1 ] && refuse "the search for $label failed"
    cat "$tmp/matches.kept" > "$tmp/matches" || refuse "the search for $label failed"
  fi
  if [ -n "$drop" ]; then
    sed -e "$drop" "$tmp/matches" > "$tmp/matches.kept" || refuse "the search for $label failed"
    cat "$tmp/matches.kept" > "$tmp/matches" || refuse "the search for $label failed"
  fi
  [ -s "$tmp/matches" ] || return 0
  LABEL=$label awk -v tab="$tab" -v max="$max" -v builtin="$builtin" '
    mode == 1 { allowed[$0] = 1; next }
    mode == 2 {
      i = index($0, ":"); n = substr($0, 1, i - 1)
      if (builtin && (n in allowed)) next
      total++
      if (total <= max) { k[n]++; text[n, k[n]] = substr($0, i + 1); last = n }
      next
    }
    (FNR in k) {
      where = substr($0, 1, index($0, tab) - 1)
      for (j = 1; j <= k[FNR]; j++) print "  " where ": " ENVIRON["LABEL"] ": " text[FNR, j]
      if (FNR == last) exit
    }
    END { if (total > max) print "  ... and " (total - max) " more: " ENVIRON["LABEL"] }
  ' mode=1 "$tmp/allowed" mode=2 "$tmp/matches" mode=3 "$scan_where" >> "$tmp/hits" \
    || refuse "the search for $label failed"
}

# A path under a user folder. A folder name is letters, digits, "_", "." and
# "-", and any byte outside ASCII (so names in other scripts match); it cannot
# start with "<", "$" or "%", so <you>, $USER and %USERNAME% never match.
#   - Behind a drive (X:, /x/ or /mnt/x/, either slash) the folder is matched
#     in any letter case, because Windows paths are often lower-cased.
#   - Without a drive only /Users/<name>/<more> and /home/<name>/<more> match,
#     spelled as macOS and Linux spell them and with something under the
#     folder, so /home/<page> and /users/42 do not. The home tree may sit
#     under /nfs, /var, /export or /net, or behind "..". A name with a byte
#     outside ASCII matches without anything under it, and so does a /Users
#     name with a space in it, up to the space.
#   - With nothing under it, /Users/<name> or /home/<name> matches as the
#     value of a key named home, homedir or home_dir (HOME=/home/<name>) and
#     as the argument of cd.
# The path may follow a one-letter option (-I/home/..., -L/Users/...) or an
# escaped newline, return or tab (\n/home/...). It is not matched inside a
# longer word or URL, nor behind "~". Behind a quote and "@", a lower-case
# /home/... is an import alias ("@/home/<dir>/x") and is excused.
# Excused as well: folder names that are not a person's (the stock list below,
# and names that are only digits).
hi=$(printf '\200-\377')
first="[A-Za-z0-9_$hi]"
later="[A-Za-z0-9_.$hi-]"
name="$first$later*"
sep='[\\/]+'
anycase='([Uu][Ss][Ee][Rr][Ss]|[Hh][Oo][Mm][Ee])'
exact='(Users|home)'
drive="([A-Za-z]:$sep|$sep([Mm][Nn][Tt]$sep)?[A-Za-z]$sep)"
under="[A-Za-z0-9_.~*{\$%<$hi-]"
tree="($sep(nfs|var|export|net)|\\.\\.)?"
quote="[\"'\`]"
left="(^|[^A-Za-z0-9_.~-]|-[A-Za-z]|\\\\[nrt]|$quote@)"
homekey="(^|[^A-Za-z0-9_.-])[Hh][Oo][Mm][Ee](_?[Dd][Ii][Rr])?$quote?[[:space:]]*[:=][[:space:]]*$quote?"
cd="(^|[^A-Za-z0-9_])cd[[:space:]]+$quote?"
user_path="$left($drive$anycase$sep$name|$tree$sep$exact$sep($name$sep$under|$later*[$hi]$later*)|${sep}Users$sep$name( [A-Za-z0-9_.-]+)+$sep)|($homekey|$cd)$sep$exact$sep$name"
stock_users='you|me|user|username|name|yourname|your-name|your_name|yourusername|your-username|your_username|myuser|myname|example|demo|foo|bar|test|tester|node|runner|runneradmin|ubuntu|debian|vscode|codespace|gitpod|coder|linuxbrew|root|app|appuser|site|admin|administrator|guest|shared|public|default|ec2-user|azureuser|vagrant|docker|containeradministrator|containeruser|nonroot|git|jenkins|circleci|travis|distiller|vsts|deploy|builder|ci|build|airflow|jovyan|pptruser|nobody|www-data|pi'
excuse="$anycase$sep($stock_users|[0-9]+)($sep.?)?\$"
excuse_exact="^[0-9]+:$quote@/home/"
scan 'path under a user folder' -e "$user_path"
excuse=
excuse_exact=

# The same folder in the dashed form the Claude Code CLI writes in project
# directory names, in any letter case.
scan 'path under a user folder' -e "(^|[^A-Za-z0-9])[A-Za-z]--[Uu][Ss][Ee][Rr][Ss]-[A-Za-z0-9_][A-Za-z0-9_.-]*"

# Session ids and session links are not searched for in binary files: image
# and document formats carry ids of their own.
scan_text=$tmp/text.nobin

# A session id: a UUID-shaped id that follows the word "session", as a key
# (session_id, sessionId, session-id, in any letter case) or in a sentence, or
# that names a transcript file (<id>.jsonl), as the Claude Code CLI writes it.
# Any other UUID-shaped id passes. Invented ids for tests and docs use the
# documented form 00000000-0000-4000-8000-xxxxxxxxxxxx, which is excused.
hex='[0-9a-fA-F]'
uuid="$hex{8}-$hex{4}-$hex{4}-$hex{4}-$hex{12}"
excuse="00000000-0000-4000-8000-$hex{12}(\\.jsonl)?\$"
scan 'session id' -i \
  -e "session([_-]?id)?$quote?[[:space:]]*[:=]?[[:space:]]*$quote?$uuid" \
  -e "$uuid\\.jsonl"
excuse=

# A link to a web session, as the Claude Code CLI writes it.
scan 'session link' -e 'claude\.ai/code/session_[A-Za-z0-9]'

scan_text=$tmp/text

# Secret shapes: prefixes that providers give their keys, at the start of a
# word and followed by enough key material that a bare prefix or a short
# placeholder does not match. In order: Anthropic, Google, GitHub (two forms),
# Slack tokens, any PEM private key, AWS access key ids, JSON Web Tokens, sk-
# keys with a known infix, bare sk- keys, Stripe-style sk_/rk_ keys,
# Perplexity, GitLab, Hugging Face, npm, Slack webhook URLs.
# Excused: a value that holds a placeholder word, or the same character eight
# times in a row (sk-xxxxxxxx...).
edge='(^|[^A-Za-z0-9_-])'
key='[A-Za-z0-9_-]'
excuse='(example|placeholder|your[-_]|[-_]here|dummy|sample|redacted|changeme)'
drop='/\(.\)\1\1\1\1\1\1\1/d'
scan 'secret shape' \
  -e "${edge}sk-ant-$key{8,}" \
  -e '(^|[^A-Za-z0-9+/_-])AIza[0-9A-Za-z_-]{35}' \
  -e "${edge}gh[pousr]_[A-Za-z0-9]{20,}" \
  -e "${edge}github_pat_[A-Za-z0-9_]{20,}" \
  -e "${edge}xox[a-z]-[A-Za-z0-9-]{10,}" \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY' \
  -e '(^|[^A-Za-z0-9+/])A[KS]IA[0-9A-Z]{16}([^A-Za-z0-9+/=]|$)' \
  -e "${edge}eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}" \
  -e "${edge}sk-(proj|svcacct|admin|or-v1)-$key{32,}" \
  -e "${edge}sk-[A-Za-z0-9]{32,}" \
  -e "${edge}[sr]k_(live|test)_[A-Za-z0-9]{20,}" \
  -e "${edge}pplx-[A-Za-z0-9]{32,}" \
  -e "${edge}glpat-$key{20,}" \
  -e "${edge}hf_[A-Za-z0-9]{30,}" \
  -e "${edge}npm_[A-Za-z0-9]{36}" \
  -e 'hooks\.slack\.com/services/T[A-Za-z0-9_]+/B[A-Za-z0-9_]+/[A-Za-z0-9_]{16,}'

# A URL with a password in it: <scheme>://<user>:<password>@, the scheme in
# any letter case, for any scheme (http, ftp, smtp, ldap, ...). The password
# runs to the last "@" before whitespace, "?", "#", a comma, a quote or a "/",
# so that host:port/path@x is not taken for one. In a database URL (with or
# without a driver, +psycopg2) the password may also hold "/".
# Excused: a password that is, as a whole, a variable or a bracketed
# placeholder ($VAR, ${VAR}, $(cmd), <...>, {...}, {{...}}, [...], %s,
# %(...)s, #{...}); one of the stock words; one without a digit that holds a
# placeholder word; and one that is the same as the user name.
db='(postgres(ql)?|mysql|mariadb|mongodb|rediss?|amqps?|mssql|sqlserver|oracle|neo4j|bolt)(\+[a-z0-9_]+)?'
db_user='[^/:@[:space:]]*'
variable='(\$[a-z_][a-z0-9_]*|\$\{[^}]*\}|\$\([^)]*\)|<[^>]*>|\{[^}]*\}\}?|\[[^]]*\]|%s|%\([^)]*\)s|#\{[^}]*\})'
stock_passwords='(pass|pw|pwd|test|user|username|root|admin|guest|token|key|apikey|api_key|pat|postgres|mysql|mariadb|mongo|mongodb|redis|rabbitmq|neo4j|sa|foo|bar|x+|\*+|\.+)'
placeholder_words='(password|passwd|secret|changeme|example|placeholder|redacted|your)'
excuse="://[^/:@]*:($variable|$stock_passwords|[^0-9]*$placeholder_words[^0-9]*)@\$"
drop='\|://\([^/:@]*\):\1@$|d'
scan 'secret shape' -i \
  -e "$db://$db_user:[^[:space:]?#,\"'\`]+@" \
  -e "(^|[^A-Za-z0-9+.-])[a-z][a-z0-9+.-]*://$db_user:[^/[:space:]?#,\"'\`]+@"
excuse=
drop=

# This clone's own patterns (extended regular expressions, matched without
# regard to case), searched like the shapes above: in added lines, messages,
# file paths and binary files, and also in the names of the pushed refs. Only
# the matched text is printed, never the patterns. The allow list does not
# apply to them.
builtin=0
if [ -s "$tmp/private-patterns" ]; then
  scan 'private pattern' -i -f "$tmp/private-patterns"
  scan_where=$tmp/refrecords
  scan_text=$tmp/reftext
  scan 'private pattern' -i -f "$tmp/private-patterns"
fi

# E-mail addresses: author, committer, tagger and message trailers, against
# the local private-emails file (extended regular expressions, matched without
# regard to case). Without that file no address is refused.
if [ -s "$tmp/private-emails" ] && [ -s "$tmp/emails" ]; then
  grep -a -n -i -E -f "$tmp/private-emails" "$tmp/emailtext" > "$tmp/matches"
  [ $? -gt 1 ] && refuse "the e-mail check failed (is every line of $hooks/private-emails a valid extended regular expression?)"
  awk -v tab="$tab" '
    mode == 1 { i = index($0, ":"); hit[substr($0, 1, i - 1)] = 1; next }
    (FNR in hit) {
      i = index($0, tab)
      print "  " substr($0, 1, i - 1) " matches the local private-emails list: " substr($0, i + 1)
    }
  ' mode=1 "$tmp/matches" mode=2 "$tmp/emails" >> "$tmp/hits" || refuse 'the e-mail check failed'
fi

if [ -s "$tmp/hits" ]; then
  say "refusing to push to $remote_name:"
  cat "$tmp/hits" >&2
  say 'fix the commits (amend or rebase). For a reviewed exception, UNDERTOW_GUARD_ALLOW=<full commit hash>;'
  say 'for a false positive that keeps coming back, the local guard-allow file. See docs/PUSH_GUARD.md.'
  if [ -n "$untrusted" ]; then
    say "if these commits are already on $untrusted, run git fetch --prune $untrusted and push again."
  fi
  exit 1
fi
pass "$@"
