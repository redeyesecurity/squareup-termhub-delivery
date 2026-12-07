#!/bin/bash
# View recent claude token usage log entries
#
# Usage:
#   token-tail.sh [--lines N] [--follow]
#
# Examples:
#   token-tail.sh              # show last 20 entries
#   token-tail.sh --lines 50   # show last 50 entries
#   token-tail.sh --follow     # tail -f the log

set -euo pipefail

LOG_DIR="${HOME}/.squareup/logs"
LOG_FILE="${LOG_DIR}/claude-usage.jsonl"

LINES=20
FOLLOW=false

# Parse arguments
while [[ $# -gt 0 ]]; do
  case "$1" in
    --lines|-n)
      LINES="$2"
      shift 2
      ;;
    --follow|-f)
      FOLLOW=true
      shift
      ;;
    *)
      echo "Error: Unknown argument $1" >&2
      echo "Usage: token-tail.sh [--lines N] [--follow]" >&2
      exit 1
      ;;
  esac
done

if [[ ! -f "$LOG_FILE" ]]; then
  echo "No log file found at $LOG_FILE" >&2
  echo "Run some claude-logged commands first to generate logs." >&2
  exit 1
fi

if [[ "$FOLLOW" == "true" ]]; then
  tail -f "$LOG_FILE" | while IFS= read -r line; do
    echo "$line" | jq -r '"\(.timestamp) [\(.caller)] \(.model) - \(.total_tokens) tokens in \(.wall_seconds)s \(if .ticket then "(\(.ticket))" else "" end)"' 2>/dev/null || echo "$line"
  done
else
  tail -n "$LINES" "$LOG_FILE" | while IFS= read -r line; do
    echo "$line" | jq -r '"\(.timestamp) [\(.caller)] \(.model) - \(.total_tokens) tokens in \(.wall_seconds)s \(if .ticket then "(\(.ticket))" else "" end)"' 2>/dev/null || echo "$line"
  done
fi
