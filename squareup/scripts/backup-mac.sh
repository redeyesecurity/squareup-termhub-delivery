#!/usr/bin/env bash
# Hourly SquareUP backup from the Mac, while GitHub Actions is locked (#400).
# Plain code, no model calls. Runs the same scripts/backup.mjs the workflow
# ran, with its own verify into a throwaway local Postgres 17 (scripts/pg-scratch.sh,
# loopback 5433), never production. Email to Matt on failure only.
# TEMPORARY: remove when Actions runs again or the job moves off this Mac (#401).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
WORK="$HOME/.local/share/redeye/tmp"
mkdir -p "$WORK"
export LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8
export TMPDIR="$WORK" PG_SCRATCH_DIR="$WORK/scratch-pg"
export SQUAREUP_VERIFY_URL='postgres://postgres@127.0.0.1:5433/postgres?sslmode=disable'
LOCK="$WORK/squareup-backup.lock"

# shellcheck source=mac-job-lib.sh
. "$ROOT/scripts/mac-job-lib.sh"
JOB=backup   # mac_alert (email to Matt, throttled) comes from the lib

# A run still going (45 min ceiling, as the workflow) blocks the next; a stale lock is cleared.
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +45 2>/dev/null)" ]; then rm -rf "$LOCK"; mkdir "$LOCK" || exit 0
  else echo "previous backup still running, skipping"; exit 0; fi
fi
cleanup() { "$ROOT/scripts/pg-scratch.sh" stop >/dev/null 2>&1; rm -rf "$LOCK"; }
trap cleanup EXIT

# Same sync the shippers do: ff-only, main only, always exits 0.
secrets run ai-context -- bash "$ROOT/scripts/sync-clone.sh" || true

cd "$ROOT" || exit 1
fail=0
"$ROOT/scripts/pg-scratch.sh" start && "$ROOT/scripts/pg-scratch.sh" assert-empty || fail=1
if [ "$fail" = 0 ]; then
  secrets run redeye_squareup -- node scripts/backup.mjs || fail=$?
fi
if [ "$fail" != 0 ]; then
  mac_alert "SquareUP hourly backup FAILED on the Mac (rc=$fail, $(date -u +%FT%TZ)). Log: ~/Library/Logs/squareup-backup.log. Newest good object may be aging."
  exit "$fail"
fi
echo "backup ok $(date -u +%FT%TZ)"
