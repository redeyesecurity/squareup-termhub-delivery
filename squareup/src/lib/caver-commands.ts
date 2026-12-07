/**
 * Comment commands on a Caver-linked case (#249, SQ-992/SQ-982): a comment
 * whose FIRST line starts with `/close`, `/reopen`, `/ack` or `/assign` acts on
 * the linked notable or incident through Caver's case-tool API
 * (caver-go docs/contracts/case-tool-api.md), instead of only mirroring the
 * comment as a note (the plain behaviour #245 already ships).
 *
 * No imports, same discipline as caver-sync-plan.ts: `parseCaverCommand` and
 * `planCaverCommand` are pure, so scripts/caver-commands-check.mjs pins the
 * parser table and the call shapes with no database and no network. The
 * network half (posting the reply comment, moving the SquareUP case, calling
 * runCaverSync) lives in the comments route, the one place that already has
 * both the DB and caver-sync.ts in scope.
 */

export type CaverVerdict = 'true_positive' | 'false_positive' | 'benign_positive' | 'duplicate';

export type CaverCommand =
  | { verb: 'close'; verdict: CaverVerdict; note: string }
  | { verb: 'reopen'; note: string }
  | { verb: 'ack' }
  | { verb: 'assign'; handle: string | null };

/** Same shape as CaverCall in caver-sync-plan.ts, restated so this file stays import-free. */
export type CaverCall = {
  method: 'PATCH' | 'POST';
  path: string;
  body: Record<string, unknown>;
  /** Content-derived, so a retry of the same SquareUP write replays on the Caver side. */
  idempotencyKey: string;
};

export interface CaverCommandContext {
  /** The notable or incident id, from caverDetectionOf(issue.external_ref). */
  detectionId: string;
  issueKey: string;
  actorHandle: string;
  /** The comment that carried the command; one command produces one plan, always the same key. */
  commentId: string;
}

/** Same shape as SyncOutcome in caver-sync.ts, restated so this file stays import-free. */
export type CaverCommandResult =
  | { sent: true; status: number; replayed: boolean }
  | { sent: false; reason: 'not_configured' | 'nothing' | 'error'; detail?: string };

export interface CaverCommandOutcome {
  detectionId: string;
  result: CaverCommandResult;
}

const ascii = (s: string, n: number): string => {
  const v = s.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 3)}...` : v;
};

/** Caver's incident numbers are "INC-...", caver-go incident_store.go; a notable id never is. */
export function isCaverIncidentId(id: string): boolean {
  return /^inc-/i.test(id.trim());
}

const VERDICT_RE = /^(true_positive|false_positive|benign_positive|benign|duplicate)\b(.*)$/i;

/**
 * Recognizes a command on the FIRST line only. Anything else (no leading verb,
 * an unrecognized verb, a verb glued onto more letters like `/closeup`) is null:
 * the plain-note behaviour, unchanged. Verdict defaults to true_positive;
 * `benign` is shorthand for `benign_positive`. `/assign none` and `/unassign`
 * both clear the owner. Trailing lines, when there are any, are folded into the
 * note so a multi-line close reason is not dropped.
 */
export function parseCaverCommand(text: string): CaverCommand | null {
  const lines = (text ?? '').replace(/\r\n/g, '\n').split('\n');
  const first = (lines[0] ?? '').trim();
  const rest = lines.slice(1).join('\n').trim();
  const withRest = (s: string): string => [s, rest].filter((v) => v.length > 0).join('\n').trim();

  let m = /^\/close\b(.*)$/i.exec(first);
  if (m) {
    const tail = m[1].trim();
    const vm = VERDICT_RE.exec(tail);
    if (vm) {
      const token = vm[1].toLowerCase();
      const verdict: CaverVerdict = token === 'benign' ? 'benign_positive' : (token as CaverVerdict);
      return { verb: 'close', verdict, note: withRest(vm[2].trim()) };
    }
    return { verb: 'close', verdict: 'true_positive', note: withRest(tail) };
  }

  m = /^\/reopen\b(.*)$/i.exec(first);
  if (m) return { verb: 'reopen', note: withRest(m[1].trim()) };

  if (/^\/ack\b/i.test(first)) return { verb: 'ack' };

  m = /^\/unassign\b/i.exec(first);
  if (m) return { verb: 'assign', handle: null };

  m = /^\/assign\b(.*)$/i.exec(first);
  if (m) {
    const arg = m[1].trim();
    if (!arg || /^none$/i.test(arg)) return { verb: 'assign', handle: null };
    const handle = arg.replace(/^@/, '').trim();
    return handle ? { verb: 'assign', handle } : { verb: 'assign', handle: null };
  }

  return null;
}

/**
 * The Caver calls one command turns into. `/close` and `/reopen` patch
 * disposition/status plus a note built from the actor, the case and the
 * command's own note text (the raw comment is NOT also mirrored as a note for
 * a command: see the route, which skips that mirror precisely so this is the
 * only note Caver gets, not a second one). `/ack` patches a notable to
 * in_progress (there is no acknowledged field on a notable) and POSTs
 * `/acknowledge` on an incident, the route the contract actually gives it.
 * `/assign` sets or clears the owner. Every call shares one idempotency key
 * per comment, so a retried write replays instead of acting twice.
 */
export function planCaverCommand(cmd: CaverCommand, ctx: CaverCommandContext): CaverCall[] {
  const { detectionId, issueKey, actorHandle, commentId } = ctx;
  const incident = isCaverIncidentId(detectionId);
  const base = incident
    ? `/api/slam/incidents/${encodeURIComponent(detectionId)}`
    : `/api/slam/notables/${encodeURIComponent(detectionId)}`;
  const idempotencyKey = `sq-${issueKey}-cmd-${commentId}`;
  const noteFor = (fallback: string, note: string): string =>
    ascii(`${actorHandle} on ${issueKey}: ${note || fallback}`, 500);

  switch (cmd.verb) {
    case 'close':
      return [{
        method: 'PATCH', path: base, idempotencyKey,
        body: { disposition: cmd.verdict, note: noteFor(`closed as ${cmd.verdict}`, cmd.note) },
      }];
    case 'reopen':
      return [{
        method: 'PATCH', path: base, idempotencyKey,
        body: { [incident ? 'state' : 'status']: 'in_progress', note: noteFor('reopened', cmd.note) },
      }];
    case 'ack':
      if (incident) {
        return [{ method: 'POST', path: `${base}/acknowledge`, idempotencyKey, body: {} }];
      }
      return [{
        method: 'PATCH', path: base, idempotencyKey,
        body: { status: 'in_progress', note: noteFor('acknowledged', '') },
      }];
    case 'assign':
      return [{ method: 'PATCH', path: base, idempotencyKey, body: { owner: cmd.handle ?? '' } }];
  }
}

/** The reply comment text: what happened, or why nothing was sent. */
export function commandEcho(cmd: CaverCommand, outcome: CaverCommandOutcome): string {
  const { detectionId, result } = outcome;
  if (!result.sent) {
    if (result.reason === 'not_configured') return 'Caver: sync is not configured, the command was not sent.';
    if (result.reason === 'nothing') return 'Caver: nothing to send.';
    return `Caver: failed to reach Caver${result.detail ? `: ${ascii(result.detail, 200)}` : ''}`;
  }
  if (result.status < 200 || result.status >= 300) {
    return `Caver refused: ${result.status}`;
  }
  const replayed = result.replayed ? ' (replayed)' : '';
  switch (cmd.verb) {
    case 'close': return `Caver: closed ${detectionId} as ${cmd.verdict}${replayed}`;
    case 'reopen': return `Caver: reopened ${detectionId}${replayed}`;
    case 'ack': return `Caver: acknowledged ${detectionId}${replayed}`;
    case 'assign': return cmd.handle
      ? `Caver: assigned ${detectionId} to ${cmd.handle}${replayed}`
      : `Caver: unassigned ${detectionId}${replayed}`;
  }
}
