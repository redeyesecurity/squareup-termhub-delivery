#!/usr/bin/env bash
# Install or refresh the SquareUP daily backup on the DS1520 NAS (#401). Run on a Mac
# where the OpenBao `secrets` tool works, from a clean checkout of the commit to deploy:
#
#   bash scripts/nas-backup-deploy.sh            deploy HEAD, write the env file, register the task
#   bash scripts/nas-backup-deploy.sh --run      the same, then run the job once and show its result
#
# What lands on the NAS (all root-only, ACLs stripped, because the docker share's ACL
# otherwise lets every local account read new files whatever their mode, home-infrastructure#152):
#   $DIR/app/            a `git archive` snapshot of HEAD plus node_modules, DEPLOYED names the commit
#   $DIR/env/backup.env  the three secrets the backup and drill read, mode 600
#   $DIR/logs/           one log per day, 30 days kept
#   image squareup-backup-tools:1 from infra/nas-backup/Dockerfile
#   DSM task "SquareUP daily backup", 03:27 local every day, emails Matt on failure
# The job runs the snapshot it was given: re-run this after changing backup.mjs or restore-drill.mjs.
# Values are read with `secrets run ... printenv` straight into the pipe, never printed.
set -euo pipefail
NAS="${SQUAREUP_NAS:-claw@192.168.1.239}"
DIR="${SQUAREUP_NAS_DIR:-/volume1/docker/squareup-backup}"
TASK_NAME="SquareUP daily backup"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
[ -z "$(git status --porcelain)" ] || { echo "working tree is not clean; deploy a commit" >&2; exit 1; }
SHA="$(git rev-parse --short=12 HEAD)"
command -v secrets >/dev/null || { echo "no OpenBao secrets tool" >&2; exit 1; }
command -v sshpass >/dev/null || { echo "sshpass is required (the NAS has no key auth)" >&2; exit 1; }

# NAS_SSH_PASSWORD reaches sshpass and sudo through the environment of one wrapper, never argv.
run_nas() {  # run_nas <secrets-run wrapper body>; inside: $SSHPASS is the password
  secrets run home-infrastructure --include NAS_SSH_PASSWORD -- bash -c "export SSHPASS=\"\$NAS_SSH_PASSWORD\"; $1"
}
SSH='sshpass -e ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15'
STAGE="/tmp/sqbk-stage-$$"

echo "staging $SHA"
git archive --format=tar HEAD | run_nas "$SSH $NAS 'umask 077 && mkdir -p $STAGE/app && tar x -C $STAGE/app && echo $SHA > $STAGE/app/DEPLOYED'"

# name=value lines, straight from OpenBao into the NAS stage file.
envline() { printf '%s=' "$1"; secrets run redeye_squareup --include "$1" -- printenv "$1" | tr -d '\n'; printf '\n'; }
{ for n in SQUAREUP_MIGRATION_URL SQUAREUP_BACKUP_KEY SQUAREUP_KEY_SQUAREUP_COPPER_15; do envline "$n"; done
  # No AWS (#432). A second copy directory, if one exists, goes in as
  # SQUAREUP_BACKUP_COPY_DIR=<container path> plus a -v mount in nas-backup-run.sh.
  :; } \
  | run_nas "$SSH $NAS 'umask 077 && cat > $STAGE/backup.env'"

INSTALL=$(cat <<EOS
set -eu
export PATH=/usr/syno/bin:/usr/local/bin:/usr/bin:/bin:\$PATH
umask 077
mkdir -p $DIR/env $DIR/logs
chown root:root $DIR $DIR/env $DIR/logs; chmod 700 $DIR $DIR/env $DIR/logs
synoacltool -del $DIR >/dev/null 2>&1 || true
rm -rf $DIR/app.new; mv $STAGE/app $DIR/app.new; chown -R root:root $DIR/app.new
mv $STAGE/backup.env $DIR/env/backup.env
chown root:root $DIR/env/backup.env; synoacltool -del $DIR/env/backup.env >/dev/null 2>&1 || true; chmod 600 $DIR/env/backup.env
rm -rf $STAGE
docker build -q -t squareup-backup-tools:1 $DIR/app.new/infra/nas-backup >/dev/null
docker pull -q postgres:17 >/dev/null
docker run --rm -e HOME=/tmp -v $DIR/app.new:/app -w /app squareup-backup-tools:1 npm ci --no-audit --no-fund --loglevel=error >/dev/null
rm -rf $DIR/app.old; [ -d $DIR/app ] && mv $DIR/app $DIR/app.old; mv $DIR/app.new $DIR/app; rm -rf $DIR/app.old
chmod 700 $DIR/app/scripts/nas-backup-run.sh
if ! synoschedtask --get | grep -q "Name: \[$TASK_NAME\]"; then
  synowebapi --exec api=SYNO.Core.TaskScheduler method=create version=4 \
    name='"$TASK_NAME"' owner='"root"' enable=true type='"script"' \
    schedule='{"date":"'"\$(date +%Y/%m/%d)"'","date_type":0,"repeat_date":1001,"week_day":"0,1,2,3,4,5,6","hour":3,"minute":27,"repeat_hour":0,"repeat_min":0,"last_work_hour":3,"monthly_week":[]}' \
    extra='{"notify_enable":true,"notify_mail":"matt@redeyesecurity.com","notify_if_error":true,"script":"$DIR/app/scripts/nas-backup-run.sh"}' >/dev/null
fi
# repeat_date 1001 is daily (1002 weekly); a create that fails must stop the deploy loudly.
synoschedtask --get | grep -q "Name: \[$TASK_NAME\]" || { echo "the DSM task was not created" >&2; exit 1; }
echo "deployed $SHA to $DIR; DSM task '$TASK_NAME' present"
EOS
)
printf '%s\n' "$INSTALL" | run_nas "{ printf '%s\n' \"\$SSHPASS\"; cat; } | $SSH $NAS \"sudo -S -p '' bash -s\""

if [ "${1:-}" = "--run" ]; then
  run_nas "printf '%s\n' \"\$SSHPASS\" | $SSH $NAS \"sudo -S -p '' $DIR/app/scripts/nas-backup-run.sh\""
fi
