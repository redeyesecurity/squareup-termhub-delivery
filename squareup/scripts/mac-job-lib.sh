# Shared helpers for the Mac launchd jobs that replace locked GitHub Actions
# schedules (#405). Sourced, not run. Plain code, no model calls.
# TEMPORARY: removed with the backup job, see #401.

mac_job_init() {  # $1 = job name
  JOB="$1"
  export PATH="$HOME/.local/bin:/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
  export LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8
  WORK="$HOME/.local/share/redeye/tmp"
  mkdir -p "$WORK"
  export TMPDIR="$WORK"
}

# Failure alert by EMAIL to matt@redeyesecurity.com via scripts/mac-alert-email.py
# (the recipient is fixed in that file). Throttled to one per 6 hours per job, so a
# job that fails every five minutes is one email, not 72 a night. A failed send is
# logged loudly and never changes the caller's exit code. $1 = subject, $2 = body.
mac_alert() {
  local stamp="$WORK/alert-$JOB.stamp" out rc here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -n "$(find "$stamp" -maxdepth 0 -mmin -360 2>/dev/null)" ]; then
    echo "alert throttled (email sent within 6h): $1"; return 0
  fi
  out="$(printf '%s\n' "${2:-$1}" | secrets run ai-context -- \
    python3 "$here/mac-alert-email.py" "$1" 2>&1)"
  rc=$?
  echo "$out"
  if [ "$rc" = 0 ]; then touch "$stamp"; else echo "ALERT EMAIL FAILED rc=$rc for: $1"; fi
  return 0
}

# mkdir lock; a lock older than $2 minutes belongs to a dead run and is cleared.
mac_lock() {  # $1 = lock dir, $2 = stale minutes
  if ! mkdir "$1" 2>/dev/null; then
    if [ -n "$(find "$1" -maxdepth 0 -mmin +"$2" 2>/dev/null)" ]; then rm -rf "$1"; mkdir "$1" || return 1
    else return 1; fi
  fi
}

# mac_timeout SECONDS cmd...: kill the command's process group member after SECONDS; rc 124.
mac_timeout() {
  local secs="$1"; shift
  "$@" & local pid=$!
  ( sleep "$secs"; kill "$pid" 2>/dev/null; sleep 5; kill -9 "$pid" 2>/dev/null ) >/dev/null 2>&1 &
  local dog=$!
  wait "$pid"; local rc=$?
  if kill -0 "$dog" 2>/dev/null; then kill "$dog" 2>/dev/null; wait "$dog" 2>/dev/null; else rc=124; fi
  return "$rc"
}
