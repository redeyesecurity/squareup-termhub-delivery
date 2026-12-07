#!/bin/bash
# Daily SquareUP backup and restore drill on the DS1520 NAS (#401). Replaces the
# Mac launchd jobs (backup-mac.sh hourly, restore-drill-mac.sh weekly), which ran a
# Homebrew Postgres on Matts-Air for their verify step.
#
# Run as root by the DSM task "SquareUP daily backup" (DSM emails Matt on a non-zero
# exit). Installed and refreshed from a Mac by scripts/nas-backup-deploy.sh.
#
#   1. backup   scripts/backup.mjs: dump, encrypt, write to the LOCAL store (hourly/ +
#               daily/ + monthly/ under $BASE/local; no AWS, #432), then restore the SAME
#               bytes into a throwaway postgres:17 container and compare every table
#               by row count and content digest.
#   2. drill    scripts/restore-drill.mjs into a second fresh postgres:17 container:
#               tables, digests, attachment bytes, and the app role reading and
#               writing what came back (#194). Then build the app against the
#               restored data and require it to serve.
#
# The verify targets stay loopback (SQ-1608): each step's tools container shares
# the throwaway Postgres container's network namespace, so 127.0.0.1:5432 IS that
# container, and nothing is published on the NAS. Secrets come from env/backup.env
# (root only, mode 600, ACL stripped) and never reach the app build.
set -uo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin:$PATH
BASE="${SQUAREUP_BACKUP_BASE:-/volume1/docker/squareup-backup}"
APP="$BASE/app"
ENVF="$BASE/env/backup.env"
IMG=squareup-backup-tools:1
PGIMG=postgres:17
LOOP='postgres://postgres@127.0.0.1:5432/postgres?sslmode=disable'
LOCK="$BASE/run.lock"
mkdir -p "$BASE/logs"
# The artefact store (#432): the only copy unless SQUAREUP_BACKUP_COPY_DIR names a second
# directory in backup.env. backup.mjs prunes it itself, after a verified run.
LOCAL="$BASE/local"
mkdir -p "$LOCAL"; chmod 700 "$LOCAL"
LOG="$BASE/logs/$(date -u +%Y-%m-%d).log"
exec > >(tee -a "$LOG") 2>&1
echo "=== squareup backup run $(date -u +%FT%TZ), code $(cat "$APP/DEPLOYED" 2>/dev/null || echo unknown)"

# One run at a time; a lock older than 3 hours is a dead run.
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +180 2>/dev/null)" ]; then rm -rf "$LOCK"; mkdir "$LOCK" || exit 1
  else echo "previous run still going, skipping"; exit 0; fi
fi
PGS=()
cleanup() {
  for c in "${PGS[@]}"; do docker rm -f "$c" >/dev/null 2>&1; docker volume rm -f "$c-data" >/dev/null 2>&1; done
  rm -rf "$LOCK"
}
trap cleanup EXIT
[ -r "$ENVF" ] || { echo "missing $ENVF (run scripts/nas-backup-deploy.sh from a Mac)"; exit 1; }

# A throwaway postgres:17 that did not exist a second ago, on a fresh volume,
# listening on its own loopback only. Asserted empty before anything restores.
pg_up() {
  local c="$1"
  docker rm -f "$c" >/dev/null 2>&1; docker volume rm -f "$c-data" >/dev/null 2>&1
  PGS+=("$c")
  docker run -d --name "$c" -v "$c-data:/var/lib/postgresql/data" \
    -e POSTGRES_HOST_AUTH_METHOD=trust "$PGIMG" -c listen_addresses=127.0.0.1 >/dev/null || return 1
  for _ in $(seq 1 60); do docker exec "$c" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep 2; done
  local n
  n=$(docker exec "$c" psql -h 127.0.0.1 -U postgres -tAc \
    "select count(*) from information_schema.tables where table_schema = 'squareup'") || return 1
  echo "squareup tables on the fresh instance $c before the restore: $n"
  [ "$n" = "0" ]
}
pg_down() { docker rm -f "$1" >/dev/null 2>&1; docker volume rm -f "$1-data" >/dev/null 2>&1; }
tools() {  # tools <pg container> <command...> : secrets in, loopback = that container
  local c="$1"; shift
  docker run --rm --network "container:$c" --env-file "$ENVF" -e SQUAREUP_VERIFY_URL="$LOOP" \
    -e SQUAREUP_BACKUP_LOCAL_DIR=/local -e HOME=/tmp -e LC_ALL=C.UTF-8 -v "$APP:/app" -v "$LOCAL:/local" -w /app "$IMG" "$@"
}

fail=0
echo "--- backup"
if pg_up sqbk-verify; then
  tools sqbk-verify node scripts/backup.mjs --local-dir /local || fail=$?
else
  echo "verify Postgres did not come up empty"; fail=1
fi
pg_down sqbk-verify

echo "--- restore drill"
if pg_up sqbk-drill; then
  tools sqbk-drill node scripts/restore-drill.mjs --url "$LOOP" || fail=$?
  if [ "$fail" = 0 ]; then
    # The app, built and served on the restored data with NO secrets: only the
    # loopback URL and placeholders, so it cannot reach production.
    docker run --rm --network container:sqbk-drill -e HOME=/tmp -e LC_ALL=C.UTF-8 \
      -e SQUAREUP_DATABASE_URL="$LOOP" -e SQUAREUP_SESSION_SECRET=drill-only-not-a-real-secret \
      -e SQUAREUP_PUBLIC_URL=http://127.0.0.1:3911 -e NEXT_TELEMETRY_DISABLED=1 \
      -v "$APP:/app" -w /app "$IMG" bash -c '
        npx next build >/tmp/build.log 2>&1 || { tail -40 /tmp/build.log; exit 1; }
        npx next start -p 3911 -H 127.0.0.1 >/tmp/serve.log 2>&1 &
        code=000
        for _ in $(seq 1 60); do code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3911/ || true); [ "$code" != 000 ] && break; sleep 2; done
        echo "GET / on the restored data -> $code"
        case "$code" in 200|302|307) exit 0;; *) tail -20 /tmp/serve.log; exit 1;; esac' || fail=$?
  fi
else
  echo "drill Postgres did not come up empty"; fail=1
fi
pg_down sqbk-drill

find "$BASE/logs" -name '*.log' -mtime +30 -delete 2>/dev/null
# Retention is backup.mjs's job (scripts/lib/backup-retention.mjs), done only after a run that
# verified: a failed night must never be the night that deletes the older copies. Here only
# leftovers of a killed write are swept.
find "$LOCAL" -name '*.part' -mmin +180 -delete 2>/dev/null
echo "local copies: $(find "$LOCAL" -type f -name '*.enc' | wc -l) artefacts, $(du -sh "$LOCAL" | cut -f1)"
if [ "$fail" != 0 ]; then echo "SQUAREUP BACKUP RUN FAILED rc=$fail $(date -u +%FT%TZ)"; exit "$fail"; fi
echo "backup ok and restore drill ok $(date -u +%FT%TZ)"
