/**
 * When a claim has stopped meaning anything, and what to say about it (SQ-103).
 *
 * Pure on purpose, and in its own file rather than beside the Perspective
 * queries, for the reason board-hygiene.ts gives: those import the database
 * layer and so cannot be loaded by a plain node check script. The half worth
 * testing has no imports at all.
 *
 * WHY THIS EXISTS. A claim here is a real lock, and the lease is what makes it
 * self-correcting: an agent that dies stops defending its ticket, and the next
 * claim wins once the lease runs out. That is the argument for SquareUP being
 * the claim system of record rather than a GitHub comment, which has no lease
 * and cannot expire. On 2026-08-26 nine OT screens sat claimed for seven days
 * by an agent that no longer existed, and only a person reading the comments
 * could tell.
 *
 * The lease does not cover every case. A claim taken with no `lease_minutes`
 * never expires either, and a lease that is still running says nothing about
 * whether any work is happening under it. The board rendered all of these as
 * one flat "held" chip, so a lane somebody is working and a lane nobody has
 * touched since Tuesday looked identical. That is the same lesson the pull
 * request stages learned in #110: a marker that covers two opposite situations
 * reports neither.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO. It never releases a claim and never
 * re-assigns one. A claim is somebody's word that they are on it, and taking it
 * off them is a judgement about whether they are really gone; the lease already
 * does the automatic half of that, on the holder's own declared terms. The
 * failure was that an abandoned lane was invisible until an agent happened to
 * try to claim it, not that a machine was not permitted to seize it.
 */

/**
 * How long a claim may go quiet before it is worth a second look.
 *
 * Two hours, which is the number board-hygiene.ts uses for a pull request that
 * has stopped moving. Deliberately not a new threshold: Matt set two hours as
 * the limit for "a claim with no progress" on 2026-08-28, and a reader should
 * not have to remember which surface counts in which units. It is repeated here
 * rather than imported so this file keeps the no-imports property that lets a
 * check script load it, and scripts/claim-health-check.mjs asserts the two
 * numbers still agree.
 */
export const CLAIM_QUIET_AFTER_HOURS = 2;

/**
 * How long a claim may stand with nothing linked before it reads as abandoned
 * rather than slow.
 *
 * A day. Every lease the fleet actually takes is measured in minutes, a worker
 * asks for 120, so a claim still standing 24 hours later either carries no
 * lease at all or has outlived any session that could plausibly still be
 * running. The case that prompted this sat for seven days, so a day is a
 * generous limit rather than a tight one.
 */
export const CLAIM_STALE_AFTER_HOURS = 24;

/** What the board can know about one live claim. */
export interface ClaimFacts {
  /** Hours since the claim was taken. */
  hoursHeld: number;
  /**
   * Hours since the last thing recorded against the ticket after the claim was
   * taken: a comment, a transition, a code link, or anything the webhook
   * receiver heard from the forge. Equal to `hoursHeld` when nothing at all has
   * been recorded, because in that case the claim itself is the last thing that
   * happened.
   */
  hoursSinceProgress: number;
  /**
   * True when a pull request or a commit has been linked to the ticket since
   * the claim was taken. Code linked BEFORE the claim does not count: the
   * question this answers is what this claim has produced, and a reviewer who
   * claims a ticket to read somebody else's pull request has produced nothing
   * yet.
   */
  codeSinceClaim: boolean;
  /** True when the claim carries a lease at all. A claim with none cannot expire on its own. */
  hasLease: boolean;
  /** True when the lease exists and has already run out. */
  leaseExpired: boolean;
  /** True when the ticket already sits in a `done` status. */
  ticketDone: boolean;
}

export type ClaimVerdict =
  /** The holder's own lease ran out. Nothing is defending this ticket. */
  | { kind: 'expired_lease'; detail: string }
  /** Held long enough, with nothing linked, that the lane reads as abandoned. */
  | { kind: 'stale_claim'; detail: string }
  /** Quiet for longer than a claim should be, but not yet old enough to call abandoned. */
  | { kind: 'at_risk_claim'; detail: string }
  /** Nothing to say. */
  | { kind: 'none' };

/** A verdict that says something, which is the only kind worth carrying to a card. */
export type ClaimAlert = Exclude<ClaimVerdict, { kind: 'none' }>;

/**
 * "45m" / "5h" / "7d", the compact age the board already prints.
 *
 * Mirrors `squareup.age_label` (db/006) on purpose, because a claim rendered on
 * a card and the same claim rendered in the Perspective detail column have to
 * read as one age rather than two.
 */
export function claimAgeLabel(hours: number): string {
  const mins = Math.max(0, Math.floor(hours * 60));
  if (mins < 60) return `${mins}m`;
  if (mins < 60 * 48) return `${Math.floor(mins / 60)}h`;
  return `${Math.floor(mins / 1440)}d`;
}

/**
 * What, if anything, to say about one live claim.
 *
 * Order matters. An expired lease comes first because it is the one fact the
 * holder themselves declared: they asked for a window and it closed, so nothing
 * is defending the ticket now and the next claim wins whatever else is true.
 *
 * Linked code comes next, and it silences the rest. A claim that produced a
 * pull request is not an abandoned lane, it is a pull request, and whether THAT
 * is sitting is board-hygiene.ts's question. Raising it here as well would put
 * one ticket in the list twice under two names, which is the double-counting
 * prVerdict already refuses for a failing check.
 *
 * Recent progress silences it too. Two hours is the point at which the fleet
 * calls a claim stalled, and a holder who commented or moved the ticket inside
 * that window is plainly still there, however old the claim is.
 */
export function claimVerdict(
  facts: ClaimFacts,
  quietAfterHours = CLAIM_QUIET_AFTER_HOURS,
  staleAfterHours = CLAIM_STALE_AFTER_HOURS,
): ClaimVerdict {
  // A claim left on a finished ticket is untidy, not a stalled lane. The work
  // landed; nobody needs sending to it.
  if (facts.ticketDone) return { kind: 'none' };

  const held = claimAgeLabel(facts.hoursHeld);
  if (facts.leaseExpired) return { kind: 'expired_lease', detail: `held ${held}, lease expired` };

  if (facts.codeSinceClaim) return { kind: 'none' };
  if (facts.hoursSinceProgress < quietAfterHours) return { kind: 'none' };

  // No lease is worth saying out loud rather than leaving to be inferred: it is
  // the difference between a claim that will correct itself and one that will
  // sit until a person notices, which is the whole complaint behind SQ-103.
  const lease = facts.hasLease ? '' : ', no lease';
  if (facts.hoursHeld >= staleAfterHours) {
    return { kind: 'stale_claim', detail: `held ${held}, nothing linked${lease}` };
  }
  return { kind: 'at_risk_claim', detail: `held ${held}, quiet${lease}` };
}
