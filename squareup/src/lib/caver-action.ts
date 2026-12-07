import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Caver actions out: the contract (SQ-992, part of SQ-982).
 *
 * The other direction from caver-alert.ts. A SOC operator (human or, later, an
 * agent) acts on a case in SquareUP, and that action calls back into Caver:
 * acknowledge, triage, assign, run a playbook, open a case. This module is the
 * WIRE CONTRACT SquareUP will POST to Caver, plus the signing scheme, and
 * nothing else. It takes no import beyond node crypto, the same rule
 * caver-alert.ts and gate-stage.ts follow, so scripts/caver-action-check.mjs
 * loads it with no database and no bundler.
 *
 * Matt decided (2026-09-15): SquareUP DEFINES this contract, and it ships
 * FLAGGED and STUBBED. The client (caver-action-client.ts) is inert until all
 * three of its envs are set, and nothing calls it yet. Caver's action endpoint
 * does not exist; publishing the contract is what lets Caver's team build to it
 * with zero live blast radius here.
 *
 * The five verbs are exactly the ones docs/CAVER-ALIGNMENT.md names, no more:
 * a sixth "close_case" was considered and dropped, because closing a case
 * overlaps the existing issue-transition path and is not in the sanctioned
 * brief. Adding a verb is a contract change Caver has to agree to, so the set is
 * pinned and asserted.
 *
 * Signing mirrors caver-alert.ts's verifyCaverSignature exactly (HMAC-SHA256
 * over the raw body, sha256= prefix), so one scheme covers both directions. The
 * SECRET is its own env, never the inbound webhook secret: a direction nobody
 * has configured must not inherit a working credential from the other, the same
 * call webhook-adapters.ts made for GitHub vs Forgejo.
 */

export const ACTION_VERBS = ['acknowledge', 'triage', 'assign', 'run_playbook', 'open_case'] as const;
export type ActionVerb = (typeof ACTION_VERBS)[number];

export function isActionVerb(v: unknown): v is ActionVerb {
  return typeof v === 'string' && (ACTION_VERBS as readonly string[]).includes(v);
}

/** The action SquareUP asks Caver to take. Every string field is ASCII-clean. */
export interface CaverActionRequest {
  /** Content-derived, stable across a retry of the same action. */
  id: string;
  verb: ActionVerb;
  /** The SquareUP case (issue key) the action is about, when there is one. */
  case_key: string | null;
  /** The Caver detection the case came from, when known. */
  detection_id: string | null;
  /** Who requested it (a SquareUP actor handle). */
  actor: string;
  /** Verb-specific arguments, e.g. { to: "analyst" } for assign, { playbook: "..." } for run_playbook. */
  params: Record<string, string>;
  /** ISO-8601, supplied by the caller (never invented here, so the contract stays pure and testable). */
  requested_at: string;
}

// clip and the id derivation are ported, not imported: caver-alert.ts keeps them
// private, and importing would couple this module to that one and force editing
// already-shipped code.
const clip = (s: string, n: number): string => {
  const v = s.replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 3)}...` : v;
};

/**
 * ASCII only, on purpose and explicitly. clip alone does NOT strip non-ASCII
 * (it collapses whitespace and truncates), and a detection title or a note can
 * carry anything. A non-ASCII byte in a signed body is a byte Caver's verifier
 * must reproduce exactly, and it is also how an em dash would reach a wire the
 * house rule forbids. So every string that enters the contract is filtered to
 * printable ASCII first.
 */
const ascii = (s: string, n: number): string => clip(s.replace(/[^\x20-\x7e]/g, ''), n);

const str = (v: unknown): string | null => {
  if (typeof v === 'string') { const t = v.trim(); return t ? t : null; }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

/** A stable, sorted-key serialization, so a retry of the same action signs identically. */
export function canonicalActionBody(req: CaverActionRequest): string {
  const params: Record<string, string> = {};
  for (const k of Object.keys(req.params).sort()) params[k] = req.params[k];
  // Fixed key order, params canonicalized: the exact bytes both sides sign.
  return JSON.stringify({
    id: req.id,
    verb: req.verb,
    case_key: req.case_key,
    detection_id: req.detection_id,
    actor: req.actor,
    params,
    requested_at: req.requested_at,
  });
}

/** The content-derived action id: stable for the same verb/target/actor/params/time. */
function deriveActionId(parts: Omit<CaverActionRequest, 'id'>): string {
  const params: Record<string, string> = {};
  for (const k of Object.keys(parts.params).sort()) params[k] = parts.params[k];
  const basis = JSON.stringify([parts.verb, parts.case_key, parts.detection_id, parts.actor, params, parts.requested_at]);
  return `act:${createHmac('sha256', 'caver-action-id').update(basis).digest('hex').slice(0, 24)}`;
}

export type BuildResult =
  | { ok: true; request: CaverActionRequest }
  | { ok: false; error: string };

/**
 * Build a validated, ASCII-clean, signable action request from loosely-typed
 * input. Refuses an unknown verb and an action that names no target: a callback
 * to Caver with nothing to act on is a mistake, not a no-op.
 */
export function buildActionRequest(input: {
  verb: unknown;
  case_key?: unknown;
  detection_id?: unknown;
  actor?: unknown;
  params?: Record<string, unknown>;
  requested_at?: unknown;
}): BuildResult {
  if (!isActionVerb(input.verb)) {
    return { ok: false, error: `unknown action verb; expected one of ${ACTION_VERBS.join(', ')}` };
  }
  const actor = str(input.actor);
  if (!actor) return { ok: false, error: 'actor is required' };
  const case_key = str(input.case_key);
  const detection_id = str(input.detection_id);
  if (!case_key && !detection_id) return { ok: false, error: 'an action must name a case_key or a detection_id' };
  const requested_at = str(input.requested_at);
  if (!requested_at || Number.isNaN(new Date(requested_at).getTime())) {
    return { ok: false, error: 'requested_at must be an ISO-8601 timestamp' };
  }

  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.params ?? {})) {
    const key = ascii(k, 60);
    const val = str(v);
    if (key && val !== null) params[key] = ascii(val, 500);
  }

  const parts: Omit<CaverActionRequest, 'id'> = {
    verb: input.verb,
    case_key: case_key ? ascii(case_key, 60) : null,
    detection_id: detection_id ? ascii(detection_id, 180) : null,
    actor: ascii(actor, 60),
    params,
    requested_at,
  };
  return { ok: true, request: { id: deriveActionId(parts), ...parts } };
}

/** The x-caver-action-signature header value for a request body. */
export function signActionBody(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

export type Verdict = 'ok' | 'bad_signature' | 'not_configured';

/**
 * Verify an action signature. Present so Caver's side has a reference verifier in
 * the same repo that defines the contract; identical scheme to
 * caver-alert.ts:verifyCaverSignature, kept here so the module stays import-free.
 */
export function verifyActionSignature(body: string, sent: string | null, secret: string | undefined): Verdict {
  if (!secret) return 'not_configured';
  if (!sent) return 'bad_signature';
  const digest = createHmac('sha256', secret).update(body).digest('hex');
  const got = sent.startsWith('sha256=') ? sent.slice('sha256='.length) : sent;
  const a = Buffer.from(got);
  const b = Buffer.from(digest);
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'bad_signature';
}
