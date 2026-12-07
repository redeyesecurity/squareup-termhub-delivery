#!/usr/bin/env bash
# pool-watch from the Mac while GitHub Actions is locked (#405). Runs the same
# scripts/pool-watch.mjs the workflow ran (270 s sampling window), every 5 min.
# Email to Matt on failure only (could not measure). TEMPORARY, see #401.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=mac-job-lib.sh
. "$ROOT/scripts/mac-job-lib.sh"
mac_job_init pool-watch
cd "$ROOT" || exit 1
# 10 minutes, as the workflow's timeout-minutes.
mac_timeout 600 secrets run redeye_squareup -- node scripts/pool-watch.mjs
rc=$?
if [ "$rc" != 0 ]; then
  mac_alert "SquareUP Mac job FAILED: pool-watch FAILED on the Mac (rc=$rc, $(date -u +%FT%TZ)): it could not measure the pool. Log: ~/Library/Logs/squareup-pool-watch.log"
  exit "$rc"
fi
echo "pool-watch ok $(date -u +%FT%TZ)"
