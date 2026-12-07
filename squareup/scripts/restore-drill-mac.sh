#!/usr/bin/env bash
# Weekly restore drill from the Mac while GitHub Actions is locked (#405).
# Same steps as restore-drill.yml: a fresh scratch Postgres 17, assert it is
# empty, restore the newest artefact into it and time it (scripts/restore-drill.mjs),
# build the app and serve the restored data. Email to Matt on failure only.
#
# The restore target is a LOOPBACK scratch cluster and nothing else: this wrapper
# checks the URL with scripts/lib/verify-target.mjs before any connection, on top
# of restore-drill.mjs's own same-host-as-live refusal. The scratch cluster uses
# port 5434 and its own directory, so it cannot collide with the hourly backup's
# (5433). The app build and server run with a minimal env (no Doppler secrets),
# so they cannot reach production. TEMPORARY, see #401.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=mac-job-lib.sh
. "$ROOT/scripts/mac-job-lib.sh"
mac_job_init restore-drill
export PG_SCRATCH_DIR="$WORK/drill-pg" PG_SCRATCH_PORT=5434
DRILL_URL="postgres://postgres@127.0.0.1:5434/postgres?sslmode=disable"
APP_PORT=3911
LOCK="$WORK/squareup-restore-drill.lock"
if ! mac_lock "$LOCK" 60; then echo "previous drill still running, skipping"; exit 0; fi
server=""
cleanup() { [ -n "$server" ] && kill "$server" 2>/dev/null; "$ROOT/scripts/pg-scratch.sh" stop >/dev/null 2>&1; rm -rf "$LOCK"; }
trap cleanup EXIT

secrets run ai-context -- bash "$ROOT/scripts/sync-clone.sh" || true
cd "$ROOT" || exit 1

fail=0
node --input-type=module -e "
import { assertVerifyTarget } from './scripts/lib/verify-target.mjs';
assertVerifyTarget(process.argv[1]);" "$DRILL_URL" || fail=1

step() { [ "$fail" = 0 ] || return 0; "$@" || fail=$?; }
step "$ROOT/scripts/pg-scratch.sh" start
step "$ROOT/scripts/pg-scratch.sh" assert-empty
step mac_timeout 1500 secrets run redeye_squareup -- node scripts/restore-drill.mjs --url "$DRILL_URL"

APPENV=(env -i PATH="$PATH" HOME="$HOME" LC_ALL=en_US.UTF-8 TMPDIR="$WORK"
  SQUAREUP_DATABASE_URL="$DRILL_URL" SQUAREUP_SESSION_SECRET=drill-only-not-a-real-secret
  SQUAREUP_PUBLIC_URL="http://127.0.0.1:$APP_PORT")
step "${APPENV[@]}" npx next build

if [ "$fail" = 0 ]; then
  "${APPENV[@]}" npx next start -p "$APP_PORT" -H 127.0.0.1 & server=$!
  code=000
  for _ in $(seq 1 60); do
    code=$(curl -s -o "$WORK/drill-body" -w '%{http_code}' "http://127.0.0.1:$APP_PORT/" || true)
    [ "$code" != "000" ] && break
    sleep 2
  done
  echo "GET / -> $code"
  case "$code" in 200|302|307) ;; *) echo "the app did not serve on the restored database"; fail=1;; esac
fi

if [ "$fail" != 0 ]; then
  mac_alert "SquareUP Mac job FAILED: weekly restore drill FAILED on the Mac (rc=$fail, $(date -u +%FT%TZ)). Log: ~/Library/Logs/squareup-restore-drill.log. Backups may not be restorable."
  exit "$fail"
fi
echo "restore drill ok $(date -u +%FT%TZ)"
