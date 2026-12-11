#!/usr/bin/env bash
# End-to-end tests. Local bare repositories stand in for GitHub and GitLab,
# and a stub curl stands in for both HTTP APIs.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

GH="$T/gh"
GL="$T/gl"
pass=0
fail=0

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com
export GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com

check() { # check DESCRIPTION COMMAND...
  local desc=$1
  shift
  if "$@" >/dev/null 2>&1; then
    pass=$((pass + 1))
    echo "ok   - $desc"
  else
    fail=$((fail + 1))
    echo "FAIL - $desc"
  fi
}

refs() { git -C "$1" for-each-ref --format='%(refname) %(objectname)' refs/heads refs/tags; }
same_refs() { [[ -n $(refs "$1") && $(refs "$1") == "$(refs "$2")" ]]; }
has_ref() { git -C "$1" rev-parse -q --verify "$2" >/dev/null; }
no_ref() { ! has_ref "$1" "$2"; }

# make_source OWNER/REPO: a "GitHub" repository with two branches and a tag.
make_source() {
  local bare="$GH/$1.git" w="$T/work/$1"
  mkdir -p "$(dirname "$bare")" "$w"
  git init -q --bare -b main "$bare"
  git init -q -b main "$w"
  git -C "$w" commit -q --allow-empty -m one
  git -C "$w" tag v1
  git -C "$w" branch feature
  git -C "$w" remote add origin "$bare"
  git -C "$w" push -q origin main feature v1
}

make_target() {
  mkdir -p "$(dirname "$GL/$1.git")"
  git init -q --bare -b main "$GL/$1.git"
}

# run VAR=value... : runs mirror.sh in a clean environment; output in $T/out.
run() {
  env -i PATH="$PATH" HOME="$T" \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
    GITHUB_SERVER_URL="$GH" GITHUB_API_URL="$T/ghapi" GITLAB_URL="$GL" \
    GITLAB_NAMESPACE=ns GITLAB_TOKEN=gl-secret GITHUB_TOKEN=gh-secret \
    CURL_LOG="$T/curl.log" GL_ROOT="$GL" GH_REPOS_JSON="$T/repos.json" \
    "$@" bash "$ROOT/mirror.sh" >"$T/out" 2>&1
}
run_fails() { ! run "$@"; }
out_has() { grep -qF -- "$1" "$T/out"; }
count_matches() { [[ $(grep -c -- "$1" "$2") -eq $3 ]]; }

# ----------------------------------------------------------- stub curl ----
mkdir -p "$T/bin"
cat > "$T/bin/curl" <<'STUB'
#!/usr/bin/env bash
method=GET
args=("$@")
for ((i = 0; i < $#; i++)); do
  if [[ ${args[i]} == -X ]]; then method=${args[i + 1]}; fi
done
url=${args[$# - 1]}
printf '%s | %s\n' "$method" "$*" >> "$CURL_LOG"
code=200
body='{}'
case "$method $url" in
  "GET "*"/user/repos?"*"page=1") body=$(<"$GH_REPOS_JSON") ;;
  "GET "*"/user/repos?"*) body='[]' ;;
  "GET "*"/protected_branches?"*) body='[{"name":"main"},{"name":"release/*"}]' ;;
  "GET "*"/api/v4/projects/"*)
    path=${url#*/api/v4/projects/}
    path=${path//%2F//}
    if [[ ! -d $GL_ROOT/$path.git ]]; then
      code=404
    elif [[ -n ${GL_DEFAULT_BRANCH:-} ]]; then
      body="{\"default_branch\":\"$GL_DEFAULT_BRANCH\"}"
    fi ;;
  "GET "*"/api/v4/namespaces/"*) body='{"id":42}' ;;
  "POST "*"/api/v4/projects")
    name=''
    for a in "$@"; do
      if [[ $a == path=* ]]; then name=${a#path=}; fi
    done
    git init -q --bare -b main "$GL_ROOT/ns/$name.git"
    code=201 ;;
  "DELETE "*) code=204; body='' ;;
  "PUT "*"/api/v4/projects/"*)
    path=${url#*/api/v4/projects/}
    path=${path//%2F//}
    for a in "$@"; do
      if [[ $a == default_branch=* ]]; then
        git -C "$GL_ROOT/$path.git" symbolic-ref HEAD "refs/heads/${a#default_branch=}"
      fi
    done ;;
  "PUT "*) ;;
  *) code=500; body='unexpected request' ;;
esac
printf '%s\n%s' "$body" "$code"
STUB
chmod +x "$T/bin/curl"
STUB_PATH="$T/bin:$PATH"

# ---------------------------------------------------------------- tests ----

echo "# single repository"
make_source o/one
make_target ns/one
check "initial mirror succeeds" run REPOS=o/one
check "branches and tags match" same_refs "$GH/o/one.git" "$GL/ns/one.git"

w="$T/work/o/one"
git -C "$w" commit -q --amend --allow-empty -m rewritten
git -C "$w" push -q --force origin main
git -C "$w" push -q origin --delete feature v1
check "dry run succeeds" run REPOS=o/one DRY_RUN=true
check "dry run changes nothing" has_ref "$GL/ns/one.git" refs/heads/feature
check "PRUNE=false succeeds" run REPOS=o/one PRUNE=false
check "PRUNE=false keeps deleted branch" has_ref "$GL/ns/one.git" refs/heads/feature
check "re-mirror succeeds" run REPOS=o/one
check "force-push and deletions propagate" same_refs "$GH/o/one.git" "$GL/ns/one.git"
check "deleted tag is gone" no_ref "$GL/ns/one.git" refs/tags/v1

git -C "$w" commit -q --amend --allow-empty -m rewritten-again
git -C "$w" push -q --force origin main
check "FORCE=false rejects a rewritten branch" run_fails REPOS=o/one FORCE=false

echo "# defaults and validation"
check "GITHUB_REPOSITORY is the default" run GITHUB_REPOSITORY=o/one
check "invalid source is rejected" run_fails REPOS='not a repo'
check "dot-segment source is rejected" run_fails REPOS='../escape'
check "dot-segment target is rejected" run_fails REPOS='o/one = grp/../escape'
check "dot-segment namespace is rejected" run_fails REPOS=o/one GITLAB_NAMESPACE='grp/..'
check "duplicate entry is rejected" run_fails REPOS=$'o/one\nO/One'
check "missing namespace is rejected" run_fails REPOS=o/one GITLAB_NAMESPACE=
check "bad boolean is rejected" run_fails REPOS=o/one PRUNE=maybe
check "trailing newline in token is accepted" run REPOS=o/one GITLAB_TOKEN=$'gl-secret\r\n'
check "embedded newline in token is rejected" run_fails REPOS=o/one GITLAB_TOKEN=$'line1\nline2'
check "comma in a comment is not a separator" \
  run REPOS=$'# a note, with a comma\no/one # always sync, to ns/one'
run REPOS_FILE="$ROOT/examples/repos.txt" || true # its repositories do not exist
check "shipped example repos.txt parses" out_has "your-user/website -> your-group/sites/website"

echo "# several repositories"
make_source o/two
make_target grp/sub/renamed
check "one failure fails the run" run_fails REPOS=$'o/missing\no/two = grp/sub/renamed, o/one # comment'
check "explicit target is used" same_refs "$GH/o/two.git" "$GL/grp/sub/renamed.git"
check "later repositories still mirror" same_refs "$GH/o/one.git" "$GL/ns/one.git"
check "failure is reported" out_has "failed: o/missing -> ns/missing"

echo "# empty source"
mkdir -p "$GH/o"
git init -q --bare -b main "$GH/o/empty.git"
cp -r "$GL/ns/one.git" "$GL/ns/empty.git"
check "empty source is skipped, not failed" run REPOS=o/empty
check "empty source leaves GitLab untouched" has_ref "$GL/ns/empty.git" refs/heads/main
check "skip is reported" out_has "skipped: o/empty (empty)"

echo "# discovery and per-repository selection"
make_source o/three
make_source o/four
make_source o/fork
make_source o/old
make_source other/x
cat > "$T/repos.json" <<'JSON'
[
  {"full_name": "o/three", "owner": {"login": "O"}, "fork": false, "archived": false},
  {"full_name": "o/four", "owner": {"login": "o"}, "fork": false, "archived": false},
  {"full_name": "o/fork", "owner": {"login": "o"}, "fork": true, "archived": false},
  {"full_name": "o/old", "owner": {"login": "o"}, "fork": false, "archived": true},
  {"full_name": "other/x", "owner": {"login": "other"}, "fork": false, "archived": false}
]
JSON
: > "$T/curl.log"
check "default on: discovery run succeeds" run PATH="$STUB_PATH" \
  DISCOVER_OWNER=o MANAGE_GITLAB=true REPOS='!o/four'
check "unlisted repository follows the default" same_refs "$GH/o/three.git" "$GL/ns/three.git"
check "archived repository is included by default" same_refs "$GH/o/old.git" "$GL/ns/old.git"
check "excluded repository is not mirrored" test ! -e "$GL/ns/four.git"
check "fork is not mirrored by default" test ! -e "$GL/ns/fork.git"
check "other owners are ignored" test ! -e "$GL/ns/x.git"
check "exclusion is reported" out_has "skipped: o/four (excluded)"
check "missing project is created privately" grep -q 'POST .*visibility=private' "$T/curl.log"
check "protected branches are unprotected" grep -q 'DELETE .*protected_branches/release%2F%2A' "$T/curl.log"
check "default branch is aligned" grep -q 'PUT .*default_branch=main' "$T/curl.log"
check "tokens never reach curl arguments" bash -c "! grep -q secret '$T/curl.log'"

rm -rf "$GL/ns/three.git" "$GL/ns/old.git"
printf '%s\n' '# always sync' 'o/four' > "$T/repos.txt"
check "default off: discovery run succeeds" run PATH="$STUB_PATH" \
  DISCOVER_OWNER=o MANAGE_GITLAB=true DEFAULT_SYNC=false REPOS_FILE="$T/repos.txt" \
  INCLUDE_FORKS=true INCLUDE_ARCHIVED=false
check "listed repository syncs despite default off" same_refs "$GH/o/four.git" "$GL/ns/four.git"
check "unlisted repository is skipped" test ! -e "$GL/ns/three.git"
check "archived repository can be left out" bash -c "! grep -q o/old '$T/out'"
check "default-off skip is reported" out_has "skipped: o/fork (default is off)"

echo "# JSON config file"
rm -rf "$GL/ns/three.git" "$GL/ns/four.git" "$GL/ns/old.git" "$GL/ns/fork.git"
make_target grp/custom
cat > "$T/ghtogl.json" <<'JSON'
{
  "owner": "o",
  "default_sync": false,
  "include_forks": true,
  "include_archived": true,
  "repos": {
    "o/three": {"sync": true},
    "o/four": {"sync": true, "target": "grp/custom"},
    "o/fork": {"sync": false}
  }
}
JSON
check "config file run succeeds" run PATH="$STUB_PATH" \
  CONFIG_FILE="$T/ghtogl.json" MANAGE_GITLAB=true DEFAULT_SYNC=true
check "config: always-sync repository syncs" same_refs "$GH/o/three.git" "$GL/ns/three.git"
check "config: target is used" same_refs "$GH/o/four.git" "$GL/grp/custom.git"
check "config: never-sync repository is excluded" out_has "skipped: o/fork (excluded)"
check "config: default_sync false beats the input" out_has "skipped: o/old (default is off)"
check "config: owner enables discovery" out_has "discovered 4 repositories owned by o"
echo '{"owner": "o", "default_sync": true}' > "$T/ghtogl.json"
check "config: default on syncs unlisted" run PATH="$STUB_PATH" \
  CONFIG_FILE="$T/ghtogl.json" MANAGE_GITLAB=true DEFAULT_SYNC=false
check "config: unlisted repository synced" same_refs "$GH/o/old.git" "$GL/ns/old.git"
echo '[1, 2' > "$T/bad.json"
check "config: invalid JSON is rejected" run_fails CONFIG_FILE="$T/bad.json"
rm -rf "$GL/ns/three.git"

check "dry run does not create projects" run PATH="$STUB_PATH" \
  REPOS=o/three MANAGE_GITLAB=true DRY_RUN=true
check "dry run left no project behind" test ! -e "$GL/ns/three.git"

echo "# fast path and API efficiency"
: > "$T/curl.log"
check "up-to-date repo skips fetch and API calls" run PATH="$STUB_PATH" \
  REPOS=o/one MANAGE_GITLAB=true
check "up-to-date status is reported" out_has "up to date"
check "up-to-date repo makes zero API calls" test ! -s "$T/curl.log"

git -C "$w" branch extra
git -C "$w" push -q origin extra
run REPOS=o/one
git -C "$w" push -q origin --delete extra
run REPOS=o/one PRUNE=false
: > "$T/curl.log"
check "PRUNE=false skips fetch when all source refs already match" run PATH="$STUB_PATH" \
  REPOS=o/one PRUNE=false MANAGE_GITLAB=true
check "PRUNE=false up-to-date is reported" out_has "up to date"
check "PRUNE=false up-to-date makes zero API calls" test ! -s "$T/curl.log"
run REPOS=o/one

git -C "$w" commit -q --allow-empty -m new-commit
git -C "$w" push -q origin main
: > "$T/curl.log"
check "matching default branch skips PUT /projects" run PATH="$STUB_PATH" \
  REPOS=o/one MANAGE_GITLAB=true GL_DEFAULT_BRANCH=main
check "new commit mirrored" same_refs "$GH/o/one.git" "$GL/ns/one.git"
check "no redundant default_branch PUT" bash -c "! grep -q '^PUT ' '$T/curl.log'"

git -C "$w" checkout -q -b trunk
git -C "$w" push -q origin trunk
git -C "$GH/o/one.git" symbolic-ref HEAD refs/heads/trunk
git -C "$w" push -q origin --delete main
: > "$T/curl.log"
check "renamed default branch mirrors and updates default" run PATH="$STUB_PATH" \
  REPOS=o/one MANAGE_GITLAB=true GL_DEFAULT_BRANCH=main
check "renamed default branch refs match" same_refs "$GH/o/one.git" "$GL/ns/one.git"
check "renamed default branch calls PUT default_branch=trunk" grep -q 'PUT .*default_branch=trunk' "$T/curl.log"

rm -rf "$GL/ns/three.git" "$GL/ns/old.git"
: > "$T/curl.log"
check "discovery stops on partial page and caches namespaces" run PATH="$STUB_PATH" \
  DISCOVER_OWNER=o MANAGE_GITLAB=true REPOS='!o/four'
check "no wasted page=2 discovery call" bash -c "! grep -q 'page=2' '$T/curl.log'"
check "namespace lookup is cached across created projects" \
  count_matches '/api/v4/namespaces/ns$' "$T/curl.log" 1

echo
echo "$pass passed, $fail failed"
((fail == 0))
