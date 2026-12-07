#!/usr/bin/env bash
# Install the SquareUP Mac launchd jobs (#400, #405, #410): backup, board-hygiene,
# pool-watch, restore-drill. The deploy clone is ~/.local/share/redeye/squareup-backup
# (created here if missing; sync-clone.sh keeps it on main). The plists are stored with
# /Users/mattlucas paths and are rewritten to THIS user's home at install, so any Mac
# with the OpenBao `secrets` tool in ~/.local/bin can run them.
#   scripts/install-backup-mac.sh            install all four
#   scripts/install-backup-mac.sh backup     install one (backup|board-hygiene|pool-watch|restore-drill)
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
CLONE="$HOME/.local/share/redeye/squareup-backup"
command -v "$HOME/.local/bin/secrets" >/dev/null || { echo "no OpenBao secrets tool at ~/.local/bin/secrets"; exit 1; }
[ -d "$CLONE/.git" ] || git clone -q https://github.com/redeyesecurity/redeye_squareup.git "$CLONE"
( cd "$CLONE" && npm ci --silent )
if [ "$#" -eq 0 ]; then set -- backup board-hygiene pool-watch restore-drill; fi
for job in "$@"; do
  LABEL="ai.etairos.squareup-$job"
  SRC="$REPO/tools/launchd-backup/$LABEL.plist"; [ -f "$SRC" ] || SRC="$REPO/tools/launchd-mac/$LABEL.plist"
  DST="$HOME/Library/LaunchAgents/$LABEL.plist"
  sed -e "s#/Users/mattlucas#$HOME#g" -e "s#<string>mattlucas</string>#<string>$USER</string>#g" "$SRC" >"$DST"
  plutil -lint "$DST" >/dev/null
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$DST"
  echo "installed $LABEL; unload: launchctl bootout gui/$(id -u)/$LABEL"
done
