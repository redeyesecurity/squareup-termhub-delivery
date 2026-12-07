#!/bin/bash
# Test the token accounting infrastructure without actually calling claude.
# Creates a mock claude command that outputs fake token usage.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_DIR=$(mktemp -d)
trap 'rm -rf "$TEST_DIR"' EXIT

echo "Testing token accounting infrastructure..."
echo ""

# Create a mock claude command
MOCK_CLAUDE="$TEST_DIR/claude"
cat > "$MOCK_CLAUDE" <<'EOF'
#!/bin/bash
# Mock claude that outputs realistic JSON format
# This matches the real claude --output-format json response

cat <<'JSONEOF'
{
  "result": "Response generated successfully.\n\nThis is a mock response for testing token accounting.",
  "modelUsage": "claude-haiku-4-5-20251001",
  "usage": {
    "input_tokens": 12345,
    "cache_creation_input_tokens": 100,
    "cache_read_input_tokens": 5000,
    "output_tokens": 6789,
    "output_tokens_details": {
      "thinking_tokens": 1234
    }
  },
  "total_cost_usd": 0.05678,
  "num_turns": 2,
  "duration_ms": 1500,
  "session_id": "test-session-12345"
}
JSONEOF

exit 0
EOF
chmod +x "$MOCK_CLAUDE"

# Temporarily add the mock to PATH
export PATH="$TEST_DIR:$PATH"

# Test 1: Basic invocation
echo "Test 1: Basic invocation with caller and ticket"
"$SCRIPT_DIR/claude-logged" --caller test-worker --ticket SQ-TEST-001 -- -p /tmp "test prompt"
echo "✓ Test 1 passed"
echo ""

# Test 2: No ticket
echo "Test 2: Invocation without ticket"
"$SCRIPT_DIR/claude-logged" --caller test-sweep -- -p /tmp "sweep test"
echo "✓ Test 2 passed"
echo ""

# Test 3: Different caller
echo "Test 3: Different caller (qa-review)"
"$SCRIPT_DIR/claude-logged" --caller qa-review -- -p /tmp "review test"
echo "✓ Test 3 passed"
echo ""

# Show the log entries
LOG_FILE="${HOME}/.squareup/logs/claude-usage.jsonl"
if [[ -f "$LOG_FILE" ]]; then
  echo "Last 3 log entries:"
  if command -v jq &> /dev/null; then
    tail -n 3 "$LOG_FILE" | jq .
  else
    tail -n 3 "$LOG_FILE"
  fi
  echo ""
else
  echo "Warning: No log file created at $LOG_FILE"
  exit 1
fi

# Test the rollup
echo "Running rollup on test data:"
echo ""
"$SCRIPT_DIR/token-rollup.mjs" --hours 1

echo ""
echo "✓ All tests passed!"
echo ""
echo "Log file: $LOG_FILE"
echo "To view logs: $SCRIPT_DIR/token-tail.sh"
echo "To see rollup: $SCRIPT_DIR/token-rollup.mjs"
