/**
 * Classifies why a server-action call failed, so the client can say why
 * instead of letting Next's "An unexpected response was received from the
 * server" bubble into the nearest error boundary and take the whole ticket
 * page with it (SQ-883).
 *
 * Deliberately no imports, same discipline as issue-move-plan.ts and
 * export-plan.ts: scripts/action-failure-check.mjs runs this file standalone,
 * and every caller (an editor's submit handler, this check) has to agree on
 * what a failure MEANS without a shared runtime to keep them in sync.
 *
 * The three named shapes, plus the catch-all:
 *
 *  - edge_blocked: something in front of Next (Cloudflare's OWASP ruleset,
 *    a WAF, a proxy) answered the action's POST with its own page instead of
 *    the RSC flight response Next's client runtime expects. Next cannot parse
 *    that and throws "An unexpected response was received from the server",
 *    which carries no status code by the time it reaches here, so the message
 *    text itself is the signal, backed up by a literal 403 when one is
 *    available (a thrown Response, or an error shaped like one).
 *  - server_error: the app responded, but with a 5xx.
 *  - network: the request never got a response at all (offline, DNS, a
 *    dropped connection) - the browser fetch layer's own "Failed to fetch"
 *    family of TypeErrors.
 *  - unknown: anything else. Still caught, still keeps the draft, just
 *    without a specific cause to name.
 *
 * Status is checked before message text, because a status is a fact and a
 * message is a guess: a 403 is edge_blocked even if its text never mentions
 * a firewall, and a real 500 must win over a coincidental substring match
 * before the message patterns get a vote.
 */

export type ActionFailureKind = 'edge_blocked' | 'server_error' | 'network' | 'unknown';

export interface ActionFailure {
  kind: ActionFailureKind;
  message: string;
}

const FAILURE_MESSAGE: Record<ActionFailureKind, string> = {
  edge_blocked: 'The site firewall refused this save. Nothing was lost; try a shorter paste or split it.',
  server_error: 'The server hit an error; your text is kept.',
  network: 'No connection; your text is kept.',
  unknown: 'The save did not go through; your text is kept.',
};

function build(kind: ActionFailureKind): ActionFailure {
  return { kind, message: FAILURE_MESSAGE[kind] };
}

function numberOr(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// A thrown Response, an error shaped like one ({status, statusText}), or a
// fetch wrapper's ({response: {status}}) all carry a status somewhere; this
// looks in each of the places this codebase's own fetch call sites throw it.
function statusOf(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const rec = err as Record<string, unknown>;
  const direct = numberOr(rec.status) ?? numberOr(rec.statusCode);
  if (direct !== null) return direct;
  if (rec.response && typeof rec.response === 'object') {
    const resp = rec.response as Record<string, unknown>;
    const nested = numberOr(resp.status) ?? numberOr(resp.statusCode);
    if (nested !== null) return nested;
  }
  return null;
}

function messageOf(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message) return rec.message;
    if (typeof rec.statusText === 'string' && rec.statusText) return rec.statusText;
    if (typeof rec.name === 'string' && rec.name) return rec.name;
  }
  return '';
}

const EDGE_BLOCKED_PATTERN = /unexpected response was received from the server|forbidden|firewall|anomaly score|blocked by/i;
const SERVER_ERROR_PATTERN = /internal server error|bad gateway|service unavailable|gateway timeout|\b50[0-9]\b/i;
const NETWORK_PATTERN = /failed to fetch|load failed|networkerror|network request failed|the network connection was lost|fetch failed|econnrefused|econnreset|enotfound|\boffline\b/i;

export function classifyActionFailure(err: unknown): ActionFailure {
  const status = statusOf(err);
  const message = messageOf(err).toLowerCase();

  // An explicit status is a fact and settles it outright, before any message
  // pattern gets a vote: a 500 that happens to mention "forbidden" in a log
  // line is still a server error, not an edge block.
  if (status === 403) return build('edge_blocked');
  if (status !== null && status >= 500 && status < 600) return build('server_error');

  if (EDGE_BLOCKED_PATTERN.test(message)) return build('edge_blocked');
  if (SERVER_ERROR_PATTERN.test(message)) return build('server_error');
  if (NETWORK_PATTERN.test(message)) return build('network');
  return build('unknown');
}

/**
 * The sessionStorage key an editor's in-progress draft is mirrored under.
 * `kind` is the entity the field belongs to ('issue' | 'project'), `key` is
 * its human key (SQ-883, CAVER), `field` is the form field name
 * (body_markdown, title, comment, ...). One namespace, so a stale draft from
 * a different ticket or field can never bleed into the wrong editor.
 */
export function draftKey(kind: string, key: string, field: string): string {
  return `squareup:draft:${kind}:${key}:${field}`;
}
