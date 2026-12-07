#!/usr/bin/env bash
# Install (or refresh) the Caver shipper launchd jobs on this box from the
# copies in the repo, so the running plists are always the committed ones.
#
# EVERY PLIST IN tools/launchd, not one named here (#205). This script used to
# name `ai.etairos.squareup-caver-shipper` in a variable, which is why adding a
# second shipper to the repo scheduled nothing: the app shipper was written for
# SQ-485, this script was never told about it, and the stream was empty for a
# year with nothing failing anywhere to say so. The directory is the list now,
# so a plist that is committed is a plist that gets installed.
#
# scripts/shipper-schedule-check.mjs is the other half, in CI: it holds
# infra/caver-config.mjs and this directory to each other, so a stream that
# claims a schedule has to have a plist here that really invokes its script.
#
#   scripts/install-shipper.sh            # all of them
#   scripts/install-shipper.sh app        # just ai.etairos.squareup-caver-app-shipper
set -euo pipefail
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)/tools/launchd"

# THE JOBS RUN FROM A DEPLOY CLONE, not from this checkout (SQ-1737, #383). A
# launchd agent is refused reads under ~/Documents, so the plists point at
# DEPLOY_DIR, and this creates it on first install and brings it to main.
# scripts/sync-clone.sh then keeps it there before every run. The path is
# hardcoded in the plists too; keep the two in step (sync-clone-check.mjs).
DEPLOY_DIR="${SQUAREUP_DEPLOY_DIR:-$HOME/.local/share/redeye/redeye_squareup}"
if [ ! -d "$DEPLOY_DIR/.git" ]; then
  origin_url="$(git -C "$(dirname "$0")/.." remote get-url origin)"
  mkdir -p "$(dirname "$DEPLOY_DIR")"
  git clone -q --branch main "$origin_url" "$DEPLOY_DIR"
  echo "created the deploy clone: $DEPLOY_DIR"
fi
bash "$DEPLOY_DIR/scripts/sync-clone.sh"
if [ ! -d "$DEPLOY_DIR/node_modules" ]; then
  ( cd "$DEPLOY_DIR" && npm ci --silent )
  echo "installed modules in the deploy clone"
fi
DST_DIR="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"

shopt -s nullglob
plists=("$SRC_DIR"/*.plist)
if [ ${#plists[@]} -eq 0 ]; then
  echo "no plists in $SRC_DIR" >&2
  exit 1
fi

# An argument filters by substring, so `install-shipper.sh app` is enough to
# refresh one job without reloading the others mid-batch.
filter="${1:-}"
installed=0
for src in "${plists[@]}"; do
  label="$(basename "$src" .plist)"
  if [ -n "$filter" ] && [[ "$label" != *"$filter"* ]]; then continue; fi
  # Lint before booting anything out: a plist that does not parse would
  # otherwise leave the old job unloaded and the new one unloadable.
  plutil -lint "$src" >/dev/null
  launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
  cp "$src" "$DST_DIR/$label.plist"
  launchctl bootstrap "gui/$UID_NUM" "$DST_DIR/$label.plist"
  launchctl kickstart -k "gui/$UID_NUM/$label"
  echo "installed and kicked: $DST_DIR/$label.plist"
  installed=$((installed + 1))
done

if [ "$installed" -eq 0 ]; then
  echo "no plist in $SRC_DIR matched '$filter'" >&2
  exit 1
fi
echo "$installed job(s) installed"
