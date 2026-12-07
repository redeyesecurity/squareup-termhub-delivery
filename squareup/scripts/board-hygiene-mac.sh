#!/usr/bin/env bash
# board-hygiene from the Mac while GitHub Actions is locked (#405). Runs what
# board-hygiene.yml ran, hourly at minute 15: board-hygiene.mjs (report only, no
# --apply), then claim-reaper.mjs even if the first failed.
# Email to Matt on failure only. TEMPORARY, see #401.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=mac-job-lib.sh
. "$ROOT/scripts/mac-job-lib.sh"
mac_job_init board-hygiene
LOCK="$WORK/squareup-board-hygiene.lock"
if ! mac_lock "$LOCK" 15; then echo "previous run still going, skipping"; exit 0; fi
trap 'rm -rf "$LOCK"' EXIT

# Same sync the backup does: ff-only, main only, always exits 0.
secrets run ai-context -- bash "$ROOT/scripts/sync-clone.sh" || true

cd "$ROOT" || exit 1
fail=0
mac_timeout 600 secrets run redeye_squareup -- node --experimental-strip-types scripts/board-hygiene.mjs || fail=$?
reap=0
mac_timeout 600 secrets run redeye_squareup -- node scripts/claim-reaper.mjs || reap=$?
if [ "$fail" != 0 ] || [ "$reap" != 0 ]; then
  mac_alert "SquareUP Mac job FAILED: board-hygiene FAILED on the Mac (report rc=$fail, claim-reaper rc=$reap, $(date -u +%FT%TZ)). Log: ~/Library/Logs/squareup-board-hygiene.log"
  exit 1
fi
echo "board-hygiene ok $(date -u +%FT%TZ)"
