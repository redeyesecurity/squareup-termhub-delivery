# Claude Token Accounting

Local token usage tracking for fleet claude invocations. Logs every `claude -p`
call with caller, ticket, model, wall time and token counts extracted from the
CLI's own output.

## Problem

Matt hit Claude API limits three times in one day. Every diagnosis was inference
from CPU time and process age, not measurement. $72 of a $100 credit vanished in
40 minutes. The fleet stopped twice on hard limits. No number anywhere said which
caller spent what.

This measures instead of guessing.

## What it records

Every wrapped call appends one JSONL entry to `~/.squareup/logs/claude-usage.jsonl`:

```json
{
  "timestamp": "2026-09-01T14:30:00Z",
  "end": "2026-09-01T14:32:15Z",
  "caller": "worker-01",
  "ticket": "SQ-862",
  "model": "claude-sonnet-4-5",
  "wall_seconds": 135,
  "input_tokens": 45231,
  "output_tokens": 3421,
  "total_tokens": 48652,
  "exit_code": 0
}
```

Token counts are extracted from the claude CLI output via grep. If the CLI format
changes, the counts fall back to zero rather than failing the invocation.

## Usage

### Wrap a claude call

```bash
scripts/claude-logged --caller worker-01 --ticket SQ-123 -- -p /path/to/project "do work"
```

Required:
- `--caller <name>`: identifies who invoked this (worker-01, qa-review, sweep, loop-name)

Optional:
- `--ticket <key>`: the ticket being worked, if any

Everything after `--` is passed verbatim to `claude`.

### View recent logs

```bash
# Last 20 entries, formatted
scripts/token-tail.sh

# Last 50 entries
scripts/token-tail.sh --lines 50

# Follow live
scripts/token-tail.sh --follow
```

### Daily rollup

```bash
# Last 24 hours, all callers
scripts/token-rollup.mjs

# Last week
scripts/token-rollup.mjs --hours 168

# One caller
scripts/token-rollup.mjs --caller worker-01
```

Output:

```
Claude Token Usage Report (last 24 hours)
Generated: 2026-09-01T18:00:00.000Z
Total entries: 42
================================================================================

Caller: worker-01
  Invocations: 28
  Total tokens: 1,234,567
  Input tokens: 890,123
  Output tokens: 344,444
  Wall time: 2h 15m 30s
  Avg tokens/call: 44,092
  Failures: 0
  Models:
    claude-sonnet-4-5: 20 calls
    claude-haiku-4: 8 calls
  Tickets: 12 unique (SQ-862, SQ-861, SQ-859, SQ-857, SQ-855, ...)

Caller: qa-review
  Invocations: 14
  Total tokens: 567,890
  ...
```

## Answers without guessing

- Which caller spent the most in the last 24 hours: sort the rollup by total_tokens
- Cost per worker run by model: `--caller worker-01`, compare avg tokens/call
- qa-review vs worker fleet line item: rollup shows both, side by side
- Cost of an orphaned session: if it is wrapped, the log says so; if not, it is invisible

## Integration with the fleet

The worker dispatch, qa-review, sweep and loop infrastructure (wherever it lives
outside this repo) should replace direct `claude -p` calls with `claude-logged`:

```bash
# Before
claude -p "$PROJECT_DIR" "$PROMPT"

# After
"$SQUAREUP_REPO/scripts/claude-logged" --caller "$CALLER_NAME" --ticket "$TICKET" -- \
  -p "$PROJECT_DIR" "$PROMPT"
```

The wrapper is transparent: same arguments, same exit code, same stdout/stderr,
plus one JSONL append.

## Scope

Local logging only. Not a dashboard, not a budget enforcer, not uploaded anywhere.
Measure first; deciding what to cap is a separate decision against real numbers.

The log file is append-only and unbounded. Rotation or archival is deferred until
the log proves large enough to matter, which it is not yet.
