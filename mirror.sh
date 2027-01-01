#!/usr/bin/env bash
# GHtoGL - mirror GitHub repositories to GitLab (branches and tags) without
# GitLab's paid pull mirroring. Configuration is read from the environment;
# see README.md for the full list.
set -euo pipefail

if ((BASH_VERSINFO[0] < 4)); then
  printf 'error: Bash 4 or newer is required (found %s)\n' "$BASH_VERSION" >&2
  exit 1
fi

log() { printf '%s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

is_http() {
  [[ $1 == http://* || $1 == https://* ]]
}

has_dot_segment() {
  case "/$1/" in
    */./*|*/../*) return 0 ;;
    *) return 1 ;;
  esac
}

sanitize_token() {
  local name=$1 val=${!1:-}
  while [[ $val == *$'\r' || $val == *$'\n' ]]; do val=${val%?}; done
  if [[ $val == *[$'\r\n']* ]]; then die "$name contains a newline"; fi
  printf -v "$name" '%s' "$val"
}

is_true() {
  case "${1,,}" in
    true|1|yes|on|sync) return 0 ;;
    false|0|no|off|skip|'') return 1 ;;
    *) die "expected true or false, got '$1'" ;;
  esac
}

trim() {
  local s=$1
  s=${s#"${s%%[![:space:]]*}"}
  s=${s%"${s##*[![:space:]]}"}
  printf '%s' "$s"
}

# ------------------------------------------------------------- config file --
# A JSON file, normally written by the settings page (docs/index.html). Values
# it contains take priority over the matching environment variables.

if [[ -n ${CONFIG_FILE:-} ]]; then
  [[ -f $CONFIG_FILE ]] || die "CONFIG_FILE '$CONFIG_FILE' not found"
  command -v jq >/dev/null || die "CONFIG_FILE needs jq"
  cfg() { jq -r "$1" "$CONFIG_FILE" | tr -d '\r'; }
  jq -e 'type == "object"' "$CONFIG_FILE" >/dev/null 2>&1 \
    || die "CONFIG_FILE '$CONFIG_FILE' is not a JSON object"

  v=$(cfg 'if .default_sync == null then empty else .default_sync end')
  DEFAULT_SYNC=${v:-${DEFAULT_SYNC:-}}
  v=$(cfg 'if .include_forks == null then empty else .include_forks end')
  INCLUDE_FORKS=${v:-${INCLUDE_FORKS:-}}
  v=$(cfg 'if .include_archived == null then empty else .include_archived end')
  INCLUDE_ARCHIVED=${v:-${INCLUDE_ARCHIVED:-}}
  v=$(cfg '.owner // empty')
  DISCOVER_OWNER=${v:-${DISCOVER_OWNER:-}}

  # "owner/repo": {"sync": false}            -> never sync
  # "owner/repo": {"sync": true}             -> always sync
  # "owner/repo": {"target": "ns/project"}   -> always sync, to that project
  v=$(cfg '(.repos // {}) | to_entries[]
    | if .value.sync == false then "!\(.key)"
      elif (.value.target // "") != "" then "\(.key) = \(.value.target)"
      else .key end')
  REPOS=${REPOS:-}$'\n'$v
fi

# ---------------------------------------------------------------- settings --

GITHUB_URL=${GITHUB_SERVER_URL:-https://github.com}
GITHUB_URL=${GITHUB_URL%/}
GITHUB_API=${GITHUB_API_URL:-https://api.github.com}
GITHUB_API=${GITHUB_API%/}
GITLAB_URL=${GITLAB_URL:-https://gitlab.com}
GITLAB_URL=${GITLAB_URL%/}
GITLAB_NAMESPACE=$(trim "${GITLAB_NAMESPACE:-}")
GITLAB_NAMESPACE=${GITLAB_NAMESPACE#/}
GITLAB_NAMESPACE=${GITLAB_NAMESPACE%/}
GITLAB_VISIBILITY=${GITLAB_VISIBILITY:-private}
DISCOVER_OWNER=$(trim "${DISCOVER_OWNER:-}")

REPOS=${REPOS:-}
if [[ -n ${REPOS_FILE:-} ]]; then
  [[ -f $REPOS_FILE ]] || die "REPOS_FILE '$REPOS_FILE' not found"
  REPOS+=$'\n'$(<"$REPOS_FILE")
fi
if [[ -z ${REPOS//[[:space:]]/} && -z $DISCOVER_OWNER ]]; then
  REPOS=${GITHUB_REPOSITORY:-}
fi

prune=0;            if is_true "${PRUNE:-true}";            then prune=1;            fi
force=0;            if is_true "${FORCE:-true}";            then force=1;            fi
manage=0;           if is_true "${MANAGE_GITLAB:-false}";   then manage=1;           fi
lfs=0;              if is_true "${LFS:-false}";             then lfs=1;              fi
dry_run=0;          if is_true "${DRY_RUN:-false}";         then dry_run=1;          fi
default_sync=0;     if is_true "${DEFAULT_SYNC:-true}";     then default_sync=1;     fi
include_forks=0;    if is_true "${INCLUDE_FORKS:-false}";   then include_forks=1;    fi
include_archived=0; if is_true "${INCLUDE_ARCHIVED:-true}"; then include_archived=1; fi

sanitize_token GITLAB_TOKEN
sanitize_token GITHUB_TOKEN

[[ -n ${REPOS//[[:space:]]/} || -n $DISCOVER_OWNER ]] \
  || die "no repositories given: set REPOS, REPOS_FILE, CONFIG_FILE or DISCOVER_OWNER"
[[ $GITHUB_URL != "$GITLAB_URL" ]] || die "GitHub and GitLab URLs are identical"
case $GITLAB_VISIBILITY in
  private|internal|public) ;;
  *) die "GITLAB_VISIBILITY must be private, internal or public" ;;
esac
if is_http "$GITLAB_URL" && [[ -z $GITLAB_TOKEN ]]; then
  die "GITLAB_TOKEN is not set"
fi
if [[ $GITLAB_URL == http://* ]]; then
  log "warning: GITLAB_URL uses plain HTTP; tokens will be sent unencrypted"
fi
if [[ $GITHUB_URL == http://* ]]; then
  log "warning: GITHUB_URL uses plain HTTP; tokens will be sent unencrypted"
fi
command -v git >/dev/null || die "git is required"
discover=0
if ((default_sync)) && [[ -n $DISCOVER_OWNER ]]; then discover=1; fi
if ((manage || discover)); then
  command -v curl >/dev/null || die "MANAGE_GITLAB and DISCOVER_OWNER need curl"
  command -v jq >/dev/null || die "MANAGE_GITLAB and DISCOVER_OWNER need jq"
fi
if ((discover)) && [[ -z $GITHUB_TOKEN ]]; then
  die "DISCOVER_OWNER needs GITHUB_TOKEN (a token that can list the owner's repositories)"
fi
if ((lfs)); then
  git lfs version >/dev/null 2>&1 || die "LFS needs git-lfs"
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# -------------------------------------------------------------------- auth --
# Tokens are handed to git through GIT_CONFIG_* environment variables, so they
# never appear in a remote URL, a process argument list or an on-disk config.

export GIT_TERMINAL_PROMPT=0
git_config_n=${GIT_CONFIG_COUNT:-0}

add_git_config() {
  export "GIT_CONFIG_KEY_${git_config_n}=$1" "GIT_CONFIG_VALUE_${git_config_n}=$2"
  git_config_n=$((git_config_n + 1))
  export GIT_CONFIG_COUNT=$git_config_n
}

# add_auth URL USER TOKEN. The empty value first discards any header already
# configured, such as the one actions/checkout leaves in the workspace. GitHub
# answers 400 to a request with two Authorization headers.
add_auth() {
  add_git_config "http.$1/.extraheader" ''
  add_git_config "http.$1/.extraheader" "$(basic_auth "$2" "$3")"
}

basic_auth() {
  printf 'Authorization: Basic %s' "$(printf '%s:%s' "$1" "$2" | base64 | tr -d '\r\n')"
}

if is_http "$GITHUB_URL" && [[ -n $GITHUB_TOKEN ]]; then
  add_auth "$GITHUB_URL" x-access-token "$GITHUB_TOKEN"
fi
if is_http "$GITLAB_URL"; then
  add_auth "$GITLAB_URL" oauth2 "$GITLAB_TOKEN"
fi

# --------------------------------------------------------------------- API --
# API tokens are passed to curl in header files for the same reason.

GITLAB_HEADER="$WORK/gitlab-header"
GITHUB_HEADER="$WORK/github-header"
(
  umask 077
  printf 'PRIVATE-TOKEN: %s\n' "${GITLAB_TOKEN:-}" > "$GITLAB_HEADER"
  printf 'Authorization: Bearer %s\n' "${GITHUB_TOKEN:-}" > "$GITHUB_HEADER"
)
API_STATUS=
API_BODY=

# http METHOD HEADER_FILE URL [curl args...] -> sets API_STATUS and API_BODY
http() {
  local method=$1 header=$2 url=$3 out
  shift 3
  out=$(curl -sS --connect-timeout 15 --max-time 60 -X "$method" -H @"$header" -w '\n%{http_code}' "$@" "$url") || return 1
  API_STATUS=${out##*$'\n'}
  API_BODY=${out%$'\n'*}
}

# api METHOD PATH [curl args...] -> GitLab API call
api() {
  local method=$1 path=$2
  shift 2
  http "$method" "$GITLAB_HEADER" "$GITLAB_URL/api/v4$path" "$@"
}

api_error() {
  log "  GitLab API: $1 failed (HTTP $API_STATUS): ${API_BODY:0:300}"
}

# Prints the full name of every repository owned by DISCOVER_OWNER that the
# GitHub token can see, one per line.
discover_repos() {
  local page=1 owner=${DISCOVER_OWNER,,} count names
  while :; do
    http GET "$GITHUB_HEADER" \
      "$GITHUB_API/user/repos?affiliation=owner,organization_member&per_page=100&page=$page" \
      -H 'Accept: application/vnd.github+json' || return 1
    if [[ $API_STATUS != 200 ]]; then
      log "GitHub API: listing repositories failed (HTTP $API_STATUS): ${API_BODY:0:300}"
      return 1
    fi
    count=$(jq 'length' <<<"$API_BODY" | tr -d '\r') || return 1
    ((count > 0)) || break
    names=$(jq -r --arg o "$owner" --argjson forks "$include_forks" --argjson arch "$include_archived" '
      .[] | select((.owner.login | ascii_downcase) == $o)
          | select($forks == 1 or (.fork | not))
          | select($arch == 1 or (.archived | not))
          | .full_name' <<<"$API_BODY" | tr -d '\r') || return 1
    [[ -z $names ]] || printf '%s\n' "$names"
    ((count == 100)) || break
    page=$((page + 1))
  done
}

declare -A ns_cache=()
PROJECT_DEFAULT_BRANCH=''
PROJECT_CREATED=0

# Returns 0 if the project exists (creating it if needed), 2 if it would be
# created but this is a dry run, 1 on error. Sets PROJECT_DEFAULT_BRANCH and
# PROJECT_CREATED.
ensure_project() {
  local dst=$1 enc=$2 ns=${1%/*} name=${1##*/} ns_id ns_key
  PROJECT_DEFAULT_BRANCH=''
  PROJECT_CREATED=0
  api GET "/projects/$enc" || return 1
  case $API_STATUS in
    200)
      PROJECT_DEFAULT_BRANCH=$(jq -r '.default_branch // empty' <<<"$API_BODY" | tr -d '\r')
      return 0 ;;
    404) ;;
    *) api_error "project lookup"; return 1 ;;
  esac
  if ((dry_run)); then
    log "  dry run: would create GitLab project $dst ($GITLAB_VISIBILITY)"
    return 2
  fi
  ns_key=${ns,,}
  ns_id=${ns_cache[$ns_key]:-}
  if [[ -z $ns_id ]]; then
    api GET "/namespaces/${ns//\//%2F}" || return 1
    if [[ $API_STATUS != 200 ]]; then api_error "namespace lookup for '$ns'"; return 1; fi
    ns_id=$(jq -r '.id' <<<"$API_BODY" | tr -d '\r')
    ns_cache[$ns_key]=$ns_id
  fi
  api POST /projects \
    --data-urlencode "name=$name" \
    --data-urlencode "path=$name" \
    --data-urlencode "namespace_id=$ns_id" \
    --data-urlencode "visibility=$GITLAB_VISIBILITY" || return 1
  if [[ $API_STATUS != 201 ]]; then api_error "project creation"; return 1; fi
  PROJECT_CREATED=1
  log "  created GitLab project $dst ($GITLAB_VISIBILITY)"
}

# GitLab protects the default branch, which blocks force-pushes and deletions.
# A mirror must accept both, so protection is removed.
unprotect_branches() {
  local enc=$1 names name
  api GET "/projects/$enc/protected_branches?per_page=100" || return 1
  if [[ $API_STATUS != 200 ]]; then api_error "protected branch listing"; return 1; fi
  # jq 1.6 leaves wildcard asterisks unescaped.
  names=$(jq -r '.[].name | @uri | gsub("[*]"; "%2A")' <<<"$API_BODY" | tr -d '\r') || return 1
  while IFS= read -r name; do
    [[ -n $name ]] || continue
    if ((dry_run)); then
      log "  dry run: would unprotect branch pattern $name"
      continue
    fi
    api DELETE "/projects/$enc/protected_branches/$name" || return 1
    if [[ $API_STATUS != 204 ]]; then api_error "unprotecting $name"; return 1; fi
    log "  unprotected branch pattern $name"
  done <<<"$names"
}

set_default_branch() {
  local enc=$1 branch=$2
  if ((dry_run)); then return 0; fi
  api PUT "/projects/$enc" --data-urlencode "default_branch=$branch" || return 1
  if [[ $API_STATUS != 200 ]]; then api_error "setting default branch to $branch"; return 1; fi
}

# ------------------------------------------------------------------ mirror --

LS_HEAD=''
LS_REFS=''

# Parses `git ls-remote --symref URL HEAD refs/heads/* refs/tags/*` output into
# LS_HEAD (default branch name without refs/heads/) and LS_REFS (branch/tag lines).
parse_ls_remote() {
  local raw=${1//$'\r'/} line ref
  LS_HEAD=''
  LS_REFS=''
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    if [[ $line == 'ref: refs/heads/'* ]]; then
      ref=${line#'ref: refs/heads/'}
      LS_HEAD=${ref%%$'\t'*}
    elif [[ $line == *$'\trefs/heads/'* || $line == *$'\trefs/tags/'* ]]; then
      LS_REFS+="$line"$'\n'
    fi
  done <<<"$raw"
}

refs_in_sync() {
  local src_refs=$1 src_head=$2 dst_refs=$3 dst_head=$4
  if ((manage)) && [[ -n $src_head && $src_head != "$dst_head" ]]; then
    return 1
  fi
  if ((prune)); then
    [[ $(printf '%s' "$src_refs" | LC_ALL=C sort) == "$(printf '%s' "$dst_refs" | LC_ALL=C sort)" ]]
    return
  fi
  # When prune is off, GitLab may keep extra deleted branches/tags; we are in
  # sync as long as every source ref already exists identically on GitLab.
  [[ -z $(LC_ALL=C comm -23 <(printf '%s' "$src_refs" | LC_ALL=C sort) <(printf '%s' "$dst_refs" | LC_ALL=C sort)) ]]
}

# Returns 0 if mirrored, 2 if already up to date, 3 if source is empty, 1 on error.
mirror_one() {
  local src=$1 dst=$2 dir=$3
  local src_url="$GITHUB_URL/$src.git" dst_url="$GITLAB_URL/$dst.git"
  local enc=${dst//\//%2F} plus='' rc need_default=0
  local src_raw src_head src_refs dst_raw dst_head dst_refs='' in_sync=0
  local -a fetch=(git -C "$dir" fetch -q --no-tags)
  local -a push=(git -C "$dir" push)

  if ((force)); then plus='+'; fi
  if ((dry_run)); then push+=(--dry-run); fi

  # Compare remote refs before fetching anything so unchanged repositories do
  # not burn bandwidth or runner minutes.
  src_raw=$(git ls-remote --symref "$src_url" HEAD 'refs/heads/*' 'refs/tags/*') \
    || { log "  fetch from GitHub failed"; return 1; }
  parse_ls_remote "$src_raw"
  src_head=$LS_HEAD
  src_refs=$LS_REFS
  if [[ $src_refs != *$'\trefs/heads/'* ]]; then
    log "  source has no branches; skipping (pruning would empty the GitLab project)"
    return 3
  fi

  if dst_raw=$(git ls-remote --symref "$dst_url" HEAD 'refs/heads/*' 'refs/tags/*' 2>/dev/null); then
    parse_ls_remote "$dst_raw"
    dst_head=$LS_HEAD
    dst_refs=$LS_REFS
    if refs_in_sync "$src_refs" "$src_head" "$dst_refs" "$dst_head"; then
      # Matching Git refs do not guarantee that LFS objects were copied.
      if ((!lfs)); then return 2; fi
      in_sync=1
    fi
  fi

  git -c init.defaultBranch=main init -q --bare "$dir" || return 1
  git -C "$dir" remote add github "$src_url" || return 1
  git -C "$dir" remote add gitlab "$dst_url" || return 1

  # For updates, let Git retrieve file contents on demand when packing the
  # push. Initial mirrors need all blobs, and LFS scans the full history.
  if [[ -n $dst_refs ]] && ((!lfs)); then fetch+=(--filter=blob:none); fi
  "${fetch[@]}" github \
    '+refs/heads/*:refs/heads/*' '+refs/tags/*:refs/tags/*' \
    || { log "  fetch from GitHub failed"; return 1; }
  if ((lfs)); then
    git -C "$dir" lfs fetch --all github || { log "  LFS fetch failed"; return 1; }
  fi

  if ((manage && !in_sync)); then
    rc=0
    ensure_project "$dst" "$enc" || rc=$?
    if ((rc == 2)); then return 0; fi
    if ((rc != 0)); then return 1; fi
    unprotect_branches "$enc" || return 1
    if [[ -n $src_head && $PROJECT_DEFAULT_BRANCH != "$src_head" ]]; then
      need_default=1
    fi
  fi

  if ((lfs && !dry_run)); then
    git -C "$dir" lfs push --all gitlab || { log "  LFS push failed"; return 1; }
  fi
  if ((in_sync)); then return 0; fi

  if ((need_default)); then
    if ((dry_run)); then
      log "  dry run: would set default branch to $src_head"
    else
      # Push first, then align the default branch, then prune (if existing project):
      # GitLab refuses to delete its default branch, so a renamed default must be
      # switched before the old name can be removed.
      "${push[@]}" gitlab "${plus}refs/heads/*:refs/heads/*" "${plus}refs/tags/*:refs/tags/*" \
        || { log "  push to GitLab failed"; return 1; }
      set_default_branch "$enc" "$src_head" || return 1
      if ((!prune || PROJECT_CREATED)); then return 0; fi
    fi
  fi

  if ((prune)); then push+=(--prune); fi
  "${push[@]}" gitlab "${plus}refs/heads/*:refs/heads/*" "${plus}refs/tags/*:refs/tags/*" \
    || { log "  push to GitLab failed"; return 1; }
}

# -------------------------------------------------------------------- main --
# Selection: a repository listed in REPOS always syncs, one listed as
# "!owner/repo" never syncs, and any other discovered repository follows
# DEFAULT_SYNC.

name_re='[A-Za-z0-9_.-]+'
declare -A target=() seen=() destination_owner=()
sources=()
ok=()
up_to_date=()
failed=()
skipped=()

# Comments go before commas are split, so a comma inside a comment is not a
# separator.
entries=''
while IFS= read -r line; do
  line=${line%%#*}
  entries+=${line//,/$'\n'}$'\n'
done <<<"$REPOS"

while IFS= read -r line; do
  line=$(trim "$line")
  [[ -n $line ]] || continue

  exclude=0
  if [[ $line == '!'* ]]; then
    exclude=1
    line=$(trim "${line#!}")
  fi
  src=$(trim "${line%%=*}")
  dst=''
  if [[ $line == *=* ]]; then dst=$(trim "${line#*=}"); fi
  src=${src%.git}
  dst=${dst%.git}
  dst=${dst#/}

  if ! [[ $src =~ ^$name_re/$name_re$ ]] || has_dot_segment "$src"; then
    die "invalid source '$src' (expected owner/repo)"
  fi
  key=${src,,}
  [[ -z ${seen[$key]:-} ]] || die "'$src' is listed more than once"
  seen[$key]=1
  if ((exclude)); then
    [[ -z $dst ]] || die "'!$src' is excluded and cannot have a target"
    skipped+=("$src (excluded)")
    continue
  fi
  if [[ -n $dst ]]; then
    if ! [[ $dst =~ ^$name_re(/$name_re)+$ ]] || has_dot_segment "$dst"; then
      die "invalid GitLab target '$dst' (expected namespace/project)"
    fi
  fi
  target[$key]=$dst
  sources+=("$src")
done <<<"$entries"

if ((discover)); then
  discovered=$(discover_repos) || die "repository discovery failed"
  count=0
  while IFS= read -r src; do
    [[ -n $src ]] || continue
    count=$((count + 1))
    key=${src,,}
    [[ -z ${seen[$key]:-} ]] || continue
    seen[$key]=1
    target[$key]=''
    sources+=("$src")
  done <<<"$discovered"
  log "discovered $count repositories owned by $DISCOVER_OWNER"
fi

# Resolve every destination before the first push. Otherwise a later source
# could force-push over an earlier mirror and prune its branches.
for src in ${sources[@]+"${sources[@]}"}; do
  dst=${target[${src,,}]}
  if [[ -z $dst ]]; then
    [[ -n $GITLAB_NAMESPACE ]] \
      || die "GITLAB_NAMESPACE is not set and '$src' has no explicit target"
    dst="$GITLAB_NAMESPACE/${src#*/}"
    if ! [[ $dst =~ ^$name_re(/$name_re)+$ ]] || has_dot_segment "$dst"; then
      die "invalid GitLab target '$dst' (expected namespace/project)"
    fi
    target[${src,,}]=$dst
  fi
  key=${dst,,}
  [[ -z ${destination_owner[$key]:-} ]] \
    || die "'${destination_owner[$key]}' and '$src' both mirror to '$dst'"
  destination_owner[$key]=$src
done

n=0
for src in ${sources[@]+"${sources[@]}"}; do
  dst=${target[${src,,}]}
  n=$((n + 1))
  log "[$n] $src -> $dst"
  rc=0
  mirror_one "$src" "$dst" "$WORK/repo-$n.git" || rc=$?
  case $rc in
    0) ok+=("$src -> $dst"); log "  ok" ;;
    2) up_to_date+=("$src -> $dst"); log "  up to date" ;;
    3) skipped+=("$src (empty)") ;;
    *) failed+=("$src -> $dst"); log "  FAILED" ;;
  esac
  rm -rf "$WORK/repo-$n.git"
done

mode=''
if ((dry_run)); then mode=' (dry run)'; fi
log ""
log "mirrored ${#ok[@]}, up to date ${#up_to_date[@]}, skipped ${#skipped[@]}, failed ${#failed[@]}$mode"
for r in ${skipped[@]+"${skipped[@]}"}; do log "skipped: $r"; done

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  # shellcheck disable=SC2016 # the backticks are Markdown, not command substitution
  {
    printf '### GitHub to GitLab mirror%s\n\n| Repository | Result |\n| --- | --- |\n' "$mode"
    for r in ${ok[@]+"${ok[@]}"}; do printf '| `%s` | ok |\n' "$r"; done
    for r in ${up_to_date[@]+"${up_to_date[@]}"}; do printf '| `%s` | up to date |\n' "$r"; done
    for r in ${failed[@]+"${failed[@]}"}; do printf '| `%s` | **failed** |\n' "$r"; done
    for r in ${skipped[@]+"${skipped[@]}"}; do printf '| `%s` | skipped |\n' "$r"; done
  } >> "$GITHUB_STEP_SUMMARY"
fi

if ((${#failed[@]} > 0)); then
  for r in "${failed[@]}"; do log "failed: $r"; done
  exit 1
fi
