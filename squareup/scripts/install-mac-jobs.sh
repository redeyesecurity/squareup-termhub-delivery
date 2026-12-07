#!/usr/bin/env bash
# Install the Mac jobs that replace locked Actions schedules (#405).
# Usage: install-mac-jobs.sh [pool-watch board-hygiene restore-drill deploy]  (default: the first three;
# `deploy` (#417) changes production, so it is installed only when named)
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)/tools/launchd-mac"
[ "$#" -gt 0 ] || set -- pool-watch board-hygiene restore-drill
for name in "$@"; do
  LABEL="ai.etairos.squareup-$name"
  plutil -lint "$DIR/$LABEL.plist" >/dev/null
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  cp "$DIR/$LABEL.plist" "$HOME/Library/LaunchAgents/$LABEL.plist"
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$LABEL.plist"
  echo "installed $LABEL; unload: launchctl bootout gui/$(id -u)/$LABEL"
done
