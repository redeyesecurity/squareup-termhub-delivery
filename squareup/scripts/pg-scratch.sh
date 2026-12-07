#!/usr/bin/env bash
# A throwaway local Postgres for the jobs that restore a backup (SQ-1608).
#
#   scripts/pg-scratch.sh start         initdb + start a cluster on 127.0.0.1:$PORT
#   scripts/pg-scratch.sh assert-empty  fail unless the instance has no squareup tables
#   scripts/pg-scratch.sh stop          stop it and remove its directory; never fails
#
# ONE implementation, used by backup.yml (the hourly verify) and restore-drill.yml
# (the weekly drill). Before this, the drill had the only copy and the hourly
# verify restored a full second copy of the schema into the LIVE database, which
# over the free-plan disk cap blocks every INSERT and takes SquareUP down
# (#189, #192). A restore target that did not exist when the job started cannot
# do that.
#
# Needs initdb, pg_ctl and psql of major $PG_SCRATCH_MAJOR (17) on PATH; call
# scripts/pg17-client.sh with the server packages first. Nothing here installs
# anything, and nothing is created outside the one directory below.
#
# Why not `services:` (#167): the qa-lane pool has a docker client and no daemon.
#
# Why 127.0.0.1 and trust auth: the instance is reachable only from this host,
# and scripts/lib/verify-target.mjs refuses to restore anywhere that is not
# loopback, so the trust auth cannot be pointed at anything of value.
set -euo pipefail

PORT="${PG_SCRATCH_PORT:-5433}"   # not 5432: this runner is shared, the default port is not ours
MAJOR="${PG_SCRATCH_MAJOR:-17}"
DIR="${PG_SCRATCH_DIR:-${RUNNER_TEMP:-/tmp}/scratch-pg}"
URL="postgres://postgres@127.0.0.1:${PORT}/postgres?sslmode=disable"

# Postgres refuses to run as root and the runner IS root. `nobody` exists
# everywhere, so the cluster runs as uid 65534 and no account is created on a
# machine this job does not own. Not root (a laptop): run as ourselves.
as_postgres() {
  if [ "$(id -u)" = "0" ]; then
    setpriv --reuid=65534 --regid=65534 --clear-groups \
      env PATH="$PATH" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" "$@"
  else
    "$@"
  fi
}

case "${1:-}" in
  start)
    initdb --version | grep -q "PostgreSQL) ${MAJOR}" || { echo "not initdb ${MAJOR}: $(initdb --version)"; exit 1; }
    [ -n "$DIR" ] || { echo "empty scratch dir"; exit 1; }
    rm -rf "$DIR"
    mkdir -p "$DIR"
    [ "$(id -u)" = "0" ] && chown -R 65534:65534 "$DIR"
    as_postgres initdb -D "$DIR/data" -U postgres --auth=trust >/dev/null
    # jit=off: the PG17 here is unpacked, not installed, so llvmjit.so is present but
    # libLLVM is not, and a large verify query that picks JIT fails to load it (#379).
    as_postgres pg_ctl -D "$DIR/data" -w start \
      -o "-p ${PORT} -c listen_addresses=127.0.0.1 -c unix_socket_directories=$DIR -c jit=off" \
      -l "$DIR/log" \
      || { echo "--- postgres log:"; cat "$DIR/log" || true; exit 1; }
    psql "$URL" -tAc 'select version()'
    echo "scratch postgres up: $URL"
    ;;
  assert-empty)
    # Otherwise a restore into a database that already had SquareUP in it would
    # pass without restoring anything, the one result a verify must not produce.
    n=$(psql "$URL" -tAc "select count(*) from information_schema.tables where table_schema = 'squareup'")
    echo "squareup tables on the fresh instance before the restore: $n"
    [ "$n" = "0" ] || { echo "the scratch target is not empty"; exit 1; }
    ;;
  stop)
    # Run under `if: always()`, so it can fire before `start` ran. Nothing to
    # stop is success; a failed stop must not mask the real failure, but the
    # directory is removed regardless so no postgres keeps listening on a shared
    # runner after the job.
    [ -n "$DIR" ] && [ -d "$DIR" ] || { echo "no scratch cluster was created"; exit 0; }
    as_postgres pg_ctl -D "$DIR/data" -m immediate -w stop 2>/dev/null || true
    rm -rf "$DIR"
    echo "scratch cluster stopped and removed"
    ;;
  *)
    echo "usage: $0 start|assert-empty|stop" >&2
    exit 2
    ;;
esac
