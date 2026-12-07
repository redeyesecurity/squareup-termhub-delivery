#!/usr/bin/env bash
# Fast-forward the clone this script lives in to origin/main, before a launchd
# shipper runs a script out of it (SQ-1737, #381).
#
# WHY. The Caver shipper jobs in tools/launchd run scripts/*.mjs straight from
# the repo checkout on the box, and nothing ever pulled it. On box local it sat
# 62 commits behind main, so #361 (the record shape HELD accepts) never ran and
# the app shipper was refused on every batch from 2026-10-10 to 2026-10-21 while
# its ticket read Done on the merge. A merged fix is not a deployed fix until
# the thing that runs it has it.
#
# SAFE BY CONSTRUCTION, and it never fails the job that calls it:
#   - ff-only: it never merges, rebases or resets. A clone that cannot
#     fast-forward is left exactly as it is, with a warning.
#   - only on main, and only with no tracked changes: a person working in this
#     checkout on another branch, or mid-edit, is never moved under their feet.
#   - npm ci only when package-lock.json changed in the fast-forward, so the
#     installed modules match the code that is about to run.
#   - a lock directory (mkdir is atomic), because both shippers share the clone
#     and their intervals can line up. A lock older than LOCK_STALE_SECS is a
#     dead holder and is taken over.
#   - every path is absolute and git runs with -C, so nothing here needs the
#     process cwd, which launchd agents cannot always read (#353, SQ-1598).
#
#   bash /abs/path/to/redeye_squareup/scripts/sync-clone.sh   # exits 0 always
#
# SYNC_CLONE_REMOTE, SYNC_CLONE_BRANCH and SYNC_CLONE_NPM override the defaults
# (origin, main, "npm ci --silent"), for scripts/sync-clone-check.mjs.
set -u

# From the script's own path, not from cd and pwd: pwd calls getcwd, which is the
# call a launchd agent under ~/Documents is refused (SQ-1598).
src="${BASH_SOURCE[0]}"
case "$src" in
  /*/scripts/sync-clone.sh) REPO="${src%/scripts/sync-clone.sh}" ;;
  *) echo "sync-clone: WARN call it by its absolute path, got '$src'; skipping" >&2; exit 0 ;;
esac
REMOTE="${SYNC_CLONE_REMOTE:-origin}"
BRANCH="${SYNC_CLONE_BRANCH:-main}"
NPM="${SYNC_CLONE_NPM:-npm ci --silent}"
LOCK_STALE_SECS="${SYNC_CLONE_LOCK_STALE_SECS:-600}"
GITDIR="$(git -C "$REPO" rev-parse --absolute-git-dir 2>/dev/null)" || { echo "sync-clone: WARN $REPO is not a git checkout, skipping" >&2; exit 0; }
LOCK="$GITDIR/sync-clone.lock"

warn() { echo "sync-clone: WARN $*" >&2; }

if ! mkdir "$LOCK" 2>/dev/null; then
  # GNU stat first: on Linux `stat -f` is filesystem status and succeeds with the
  # wrong number, while BSD stat rejects `-c` and falls through to `-f %m`.
  mtime="$(stat -c %Y "$LOCK" 2>/dev/null || stat -f %m "$LOCK" 2>/dev/null || date +%s)"
  age=$(( $(date +%s) - mtime ))
  if [ "$age" -lt "$LOCK_STALE_SECS" ]; then
    echo "sync-clone: another sync holds the lock (${age}s), skipping"
    exit 0
  fi
  warn "taking over a lock held ${age}s"
  rmdir "$LOCK" 2>/dev/null; mkdir "$LOCK" 2>/dev/null || { warn "could not take the lock, skipping"; exit 0; }
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

branch="$(git -C "$REPO" rev-parse --abbrev-ref HEAD 2>/dev/null)"
if [ "$branch" != "$BRANCH" ]; then
  warn "$REPO is on '$branch', not $BRANCH; not moving it"
  exit 0
fi
if [ -n "$(git -C "$REPO" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
  warn "$REPO has tracked changes; not moving it"
  exit 0
fi
# NO KEYCHAIN, AND A HARD TIME LIMIT (#383). Under launchd both `gh auth
# git-credential` and osxkeychain block forever on the keychain, and a blocked
# fetch blocks the shipper behind it. So every inherited credential helper is
# cleared, the one helper left reads a token from the environment by NAME (the
# value is never on argv or in .git/config), and the fetch is killed after
# SYNC_CLONE_FETCH_TIMEOUT seconds. The plists run this under
# `secrets run ai-context` (OpenBao; Doppler was revoked 2026-11-03, #410).
export GIT_TERMINAL_PROMPT=0
export SYNC_CLONE_GIT_TOKEN="${SYNC_CLONE_GIT_TOKEN:-${GH_REDEYE_GIT_FINEGRAINED:-}}"
FETCH_TIMEOUT="${SYNC_CLONE_FETCH_TIMEOUT:-60}"
git -C "$REPO" -c credential.helper= \
  -c 'credential.helper=!f() { test "$1" = get && test -n "$SYNC_CLONE_GIT_TOKEN" && printf "username=x-access-token\npassword=%s\n" "$SYNC_CLONE_GIT_TOKEN"; }; f' \
  fetch -q "$REMOTE" "$BRANCH" 2>/dev/null &
fetch_pid=$!
waited=0
while kill -0 "$fetch_pid" 2>/dev/null; do
  if [ "$waited" -ge "$FETCH_TIMEOUT" ]; then
    pkill -TERM -P "$fetch_pid" 2>/dev/null; kill -TERM "$fetch_pid" 2>/dev/null
    warn "fetch $REMOTE $BRANCH did not finish in ${FETCH_TIMEOUT}s; killed it, running the code already here"
    exit 0
  fi
  sleep 1; waited=$((waited + 1))
done
if ! wait "$fetch_pid"; then
  warn "fetch $REMOTE $BRANCH failed; running the code already here"
  exit 0
fi
before="$(git -C "$REPO" rev-parse HEAD)"
if ! git -C "$REPO" merge -q --ff-only FETCH_HEAD 2>/dev/null; then
  warn "$REPO cannot fast-forward to $REMOTE/$BRANCH; left as is"
  exit 0
fi
after="$(git -C "$REPO" rev-parse HEAD)"
if [ "$before" = "$after" ]; then
  exit 0
fi
echo "sync-clone: $REPO ${before:0:9} -> ${after:0:9}"
if ! git -C "$REPO" diff --quiet "$before" "$after" -- package-lock.json; then
  echo "sync-clone: package-lock.json changed, running $NPM"
  ( cd "$REPO" && $NPM ) || warn "$NPM failed; the scripts may run against stale modules"
fi
exit 0
