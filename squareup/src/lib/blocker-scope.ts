/**
 * Whether a ticket may be claimed, given the tickets that block it (#118).
 *
 * Pure and import-free for the same reason as sprint-scope.ts: model.ts imports
 * the database layer, so a plain node check script cannot load it, and the half
 * worth testing is the half with no imports.
 *
 * WHY THIS EXISTS. `issue_links` has carried a `blocks` type since the first
 * migration, `listIssues` has had a correct `unblocked` filter for as long, and
 * four `blocks` links are set in production. None of it stopped anything: the
 * claim endpoint never looked, so a ticket whose blocker was still open was as
 * claimable as any other. That is the same shape as sprint scope before #103,
 * a mechanism present and unenforced, and it produced the same result on
 * 2026-08-28: SQ-352 and SQ-353 were worked in parallel, both built Nav.tsx,
 * and the second one to merge arrived as a conflict a human had to resolve by
 * hand. Matt's rule is the plain one, you would never assign B if A is not
 * merged.
 *
 * THE DIRECTION MATTERS AND IS EASY TO GET BACKWARDS. A row is stored once and
 * read both ways: `from_id blocks to_id` means the TO side is the one that
 * cannot proceed. Inverting that would refuse exactly the wrong ticket, and
 * would do it quietly, because a board where the blocker is unclaimable and the
 * blocked work is open looks superficially fine. So the direction is decided
 * here, in code a check script can call, rather than only inside a SQL join.
 *
 * THE OPEN TEST LIVES HERE TOO. `listIssues`'s `unblocked` filter says the same
 * thing in SQL (`bs.category <> 'done'`, model.ts around line 211). Two
 * expressions of one rule can drift, so this module is the canonical one: the
 * claim path calls it, and the SQL filter is the list-shaped restatement used
 * for `?unblocked=true`. If "resolved" ever stops meaning category = done, both
 * have to move, and the check script beside this file is where that is caught.
 */

/** Link types `issue_links` accepts. Only `blocks` stops a claim. */
export const BLOCKING_LINK_TYPE = 'blocks';

/**
 * One `issue_links` row, flattened with the from-side issue it points at.
 *
 * Both keys are carried rather than a pre-computed "is this mine" flag, so the
 * direction is decided by this module and can be asserted against a fixture
 * rather than trusted.
 */
export interface LinkNeighbour {
  /** `blocks`, `relates`, `duplicates` or `causes`. */
  type: string;
  /** Key of the issue the link points FROM, the one doing the blocking. */
  fromKey: string;
  /** Key of the issue the link points TO, the one that is blocked. */
  toKey: string;
  /** Title of the from-side issue, for the refusal message. */
  fromTitle: string;
  /** Status name of the from-side issue, for the refusal message. */
  fromStatusName: string;
  /** Status category of the from-side issue: todo, in_progress or done. */
  fromStatusCategory: string;
}

/** A blocker that has not been resolved yet. */
export interface OpenBlocker {
  key: string;
  title: string;
  statusName: string;
}

/** Case-insensitive key compare, because issue keys are matched that way. */
const sameKey = (a: string, b: string) => a.trim().toUpperCase() === b.trim().toUpperCase();

/**
 * The unresolved blockers of `subjectKey`, in the order given.
 *
 * Three filters, each of which has a wrong answer that fails quietly:
 * the link type (a `relates` link is context, not a dependency), the direction
 * (see the header), and whether the blocker is finished.
 */
export function openBlockersFor(
  subjectKey: string,
  links: readonly LinkNeighbour[]
): OpenBlocker[] {
  return links
    .filter((l) => l.type === BLOCKING_LINK_TYPE)
    .filter((l) => sameKey(l.toKey, subjectKey))
    .filter((l) => l.fromStatusCategory !== 'done')
    .map((l) => ({ key: l.fromKey, title: l.fromTitle, statusName: l.fromStatusName }));
}

export interface BlockerScopeInput {
  /** Unresolved blockers of the ticket being claimed. */
  blockers: readonly OpenBlocker[];
  /** True when the ticket is flagged security by any convention in use. */
  isSecurity: boolean;
  /** Caller explicitly asked to bypass the blocker rule. */
  override?: boolean;
  /** Why they are bypassing it. Required when `override` is set. */
  overrideReason?: string | null;
}

export type BlockerScopeDecision =
  | { allowed: true; via: 'unblocked' | 'security' | 'override'; reason?: string }
  | { allowed: false; code: 'blocked_by_open_issue' | 'override_needs_reason'; message: string };

/** The shortest reason we will accept. Matches sprint-scope on purpose. */
export const OVERRIDE_REASON_MIN = 8;

/** Every blocker named, so the answer is actionable without a second request. */
function describe(blockers: readonly OpenBlocker[]): string {
  return blockers.map((b) => `${b.key} (${b.statusName}) ${b.title}`).join('; ');
}

/** Decide whether this claim may proceed. Pure: no clock, no database, no io. */
export function blockerScopeDecision(input: BlockerScopeInput): BlockerScopeDecision {
  // Security first, so no other rule can delay a finding. Same precedence as
  // sprint scope, and for the same reason: a lock that can hold up a security
  // fix is worse than the drift it prevents.
  if (input.isSecurity) return { allowed: true, via: 'security' };

  if (input.blockers.length === 0) return { allowed: true, via: 'unblocked' };

  if (input.override) {
    const reason = (input.overrideReason ?? '').trim();
    if (reason.length < OVERRIDE_REASON_MIN) {
      return {
        allowed: false,
        code: 'override_needs_reason',
        message:
          'Claiming a blocked ticket needs a reason of at least ' +
          `${OVERRIDE_REASON_MIN} characters. Send {"override_blocked": true, "reason": "..."}. ` +
          'The reason is recorded on the ticket so work started ahead of its blocker is visible.',
      };
    }
    return { allowed: true, via: 'override', reason };
  }

  const count = input.blockers.length;
  return {
    allowed: false,
    code: 'blocked_by_open_issue',
    message:
      `This ticket is blocked by ${count} unresolved ${count === 1 ? 'ticket' : 'tickets'}: ` +
      `${describe(input.blockers)}. Starting it before ${count === 1 ? 'that lands' : 'those land'} ` +
      'means building on work that can still change, which arrives later as a merge conflict. ' +
      'Pick something unblocked, or ask the PM to reorder, ' +
      'or send {"override_blocked": true, "reason": "..."} to claim it anyway and have that recorded.',
  };
}
