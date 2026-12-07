/**
 * Whether a ticket may be claimed, given the sprint it is in (#103).
 *
 * Pure on purpose, and in its own file rather than beside claimIssue in
 * model.ts, because model.ts imports the database layer and so cannot be loaded
 * by a plain node check script. Same split as sprint-progress.ts against
 * perspective.ts, and vcs-refs.ts against vcs-link.ts: the half worth testing
 * has no imports at all.
 *
 * WHY THIS EXISTS AS CODE AND NOT AS A SENTENCE IN A PROMPT. Matt runs one-day
 * sprints and the fleet is meant to work only sprint items. That was policy
 * with nothing behind it, so on 2026-08-28 a ticket in a FUTURE sprint was
 * claimed and carried to In Review, and twelve items were in flight in a
 * non-active sprint or no sprint at all. This repo has twice learned the same
 * lesson: claim-as-comment produced duplicate builds until claiming became an
 * atomic endpoint, and a verbal merge hold leaked five times in one night until
 * holds became draft PRs. A rule enforced by remembering it is not enforced.
 *
 * WHY IT IS NO LONGER A LOCK (SQ-1433, 2026-10-03). The lock also refused
 * every status write on a backlog ticket, because a status PATCH is
 * claim-on-write. Closing duplicates and noise during the GitHub reconciliation
 * returned `not_in_active_sprint` twenty times in ten minutes and quarantined
 * the PM agent for doing triage. Matt: "I want to be able to work on and
 * comment on items not in a Sprint, just prioritize ones in a sprint if working
 * auto." So the sprint rule is a PREFERENCE now, and it lives where a preference
 * belongs: the sidecar picks sprint items first and the worker prompt says so.
 * What this file keeps is the visibility: off-sprint work is still named in the
 * claim response and still written as an `issue.claimed_off_sprint` event.
 *
 * Three decisions live here:
 *
 * 1. ACTIVE IS THE NORM. A future sprint is queued work and a completed one is
 *    history. A claim out of either succeeds, but is reported as `off_sprint`
 *    with a note, never as an ordinary claim.
 * 2. OFF-SPRINT WORK IS LOUD. A reason may be sent and is recorded when it is;
 *    with no reason the event is still written, so off-sprint work is answerable
 *    off the record rather than invisible. Nothing is refused.
 * 3. SECURITY IS NEVER BLOCKED, and is reported as such. Matt's standing rule is
 *    that a security finding freezes every lane and IS the work.
 */

/**
 * Sprint states a ticket can sit in. `null` means the ticket is in no sprint,
 * which types.ts `SprintState` cannot express because a sprint row always has
 * one. Distinct name so the two are never confused at a call site.
 */
export type ClaimSprintState = 'active' | 'future' | 'completed' | null;

export interface ClaimScopeInput {
  /** State of the sprint the ticket belongs to, or null when it has none. */
  sprintState: ClaimSprintState;
  /** Name of that sprint, for the refusal message. Null when there is none. */
  sprintName?: string | null;
  /** True when the ticket is flagged security by any convention in use. */
  isSecurity: boolean;
  /** Caller explicitly flagged this as off-sprint work (kept for API compatibility). */
  override?: boolean;
  /** Why they are working off-sprint. Optional; recorded when given. */
  overrideReason?: string | null;
}

/**
 * Every decision allows the claim. `via` says what kind of claim it was, so a
 * caller and the event log can tell an ordinary sprint claim from off-sprint
 * work without reading the board back: `in_sprint`, `security`, `override`
 * (off-sprint with a stated reason) or `off_sprint` (off-sprint, no reason
 * given). `note` is set on the two off-sprint kinds and names where the ticket
 * actually sits.
 */
export type ClaimScopeDecision = {
  allowed: true;
  via: 'in_sprint' | 'security' | 'override' | 'off_sprint';
  reason?: string;
  note?: string;
};

/** A reason shorter than this is not a reason, and is recorded as none given. */
export const OVERRIDE_REASON_MIN = 8;

/**
 * Security tickets carry one of two conventions, and on live data the two do
 * not overlap at all: ten tickets use a `[sec]` title prefix and carry no
 * `security` label, six carry the label and use no prefix. The prefixed ones
 * arrive as mirrors of caver-go findings, the labelled ones are raised natively
 * here. Honouring only one signal would silently block half of all security
 * work, so both count. Converging the conventions is tracked separately.
 */
export function isSecurityIssue(input: { title?: string | null; labels?: readonly string[] | null }): boolean {
  const title = (input.title ?? '').trimStart();
  if (/^\[sec\]/i.test(title)) return true;
  return (input.labels ?? []).some((l) => l.trim().toLowerCase() === 'security');
}

/** Decide whether this claim may proceed. Pure: no clock, no database, no io. */
export function claimScopeDecision(input: ClaimScopeInput): ClaimScopeDecision {
  // Security first, so no other rule can delay a finding.
  if (input.isSecurity) return { allowed: true, via: 'security' };

  if (input.sprintState === 'active') return { allowed: true, via: 'in_sprint' };

  const where = input.sprintName
    ? `is in "${input.sprintName}", which is ${input.sprintState === 'future' ? 'queued and has not started' : 'finished'}`
    : 'is not in any sprint';
  const note =
    `This ticket ${where}. Working it is fine; the fleet's auto-work prefers the active sprint, ` +
    'and this claim is recorded as off-sprint so it stays visible.';

  const reason = (input.overrideReason ?? '').trim();
  if (reason.length >= OVERRIDE_REASON_MIN) return { allowed: true, via: 'override', reason, note };
  return { allowed: true, via: 'off_sprint', note };
}
