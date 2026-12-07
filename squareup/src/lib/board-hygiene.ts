/**
 * When a ticket with a pull request needs somebody, and what to say about it (#110).
 *
 * Pure on purpose, and in its own file rather than beside the Perspective
 * queries, because those import the database layer and so cannot be loaded by a
 * plain node check script. Same split as gate-stage.ts against the webhook
 * receiver and sprint-scope.ts against model.ts: the half worth testing has no
 * imports at all.
 *
 * WHY THIS EXISTS. On 2026-08-28 the board sat at 42 percent for three hours
 * with nothing closing. Four pull requests were green, mergeable and untouched,
 * two of them since the previous day, and nobody merged them. Their tickets all
 * read "In Review", which is also what a ticket reads while somebody is actively
 * reviewing it. The board rendered a jam and a healthy queue identically, so
 * there was nothing to notice. Merging the four took minutes and moved the
 * sprint to 63 percent.
 *
 * The lesson is the same one the gate stages already learned: a status that
 * covers two opposite situations reports neither. "In review" is a place; "green
 * and mergeable and nothing has moved since yesterday" is a fact somebody can
 * act on.
 *
 * A SECOND CONDITION shares the hourly post and does not live here: a sprint
 * closed without a retro (#124). Its rule is `retroGapVerdict` in
 * sprint-retro.ts, so every retro decision has one home and one check script,
 * and scripts/board-hygiene.mjs reports both in the same line to `#main`.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO. It never merges anything. Merging is a
 * judgement about whether a change should land, and the review status exists
 * precisely to hold that judgement open. The failure was that nobody was TOLD,
 * not that a machine was not permitted to press the button.
 */

/**
 * How long a pull request may sit untouched before it is worth raising.
 *
 * Two hours, set by Matt on 2026-08-28 after watching the board sit for an
 * afternoon: "we need to lower our thresholds and say 2 hours is the limit for
 * a claim with no progress". The same number governs the claim reaper (SQ-348),
 * deliberately, so a stalled PR and a stalled claim mean the same thing to a
 * reader rather than two numbers nobody can remember.
 *
 * Short enough to catch a jam inside the working day it happened, and a review
 * genuinely in progress posts something inside two hours. It was six, which
 * would still have caught the four that stalled today, but only long after they
 * had cost the day.
 */
export const STALL_AFTER_HOURS = 2;

/** A pull request's merge state, as far as the board can know it. */
export type LinkState = 'open' | 'merged' | 'closed' | 'unknown';

/**
 * What the checks say, when anything says it.
 *
 * `unknown` is a first-class answer and not a synonym for pending. Check
 * coverage is uneven across repos: caver-collector delivers check_run events for
 * every pull request, redeye_squareup subscribes only to pull_request, so most
 * of its links have no check history at all. Claiming a pull request is green
 * when nothing ever reported on it would be inventing evidence.
 */
export type ChecksState = 'passing' | 'failing' | 'pending' | 'unknown';

export interface PrFacts {
  /** The linked pull request's state, from the code link the webhook maintains. */
  link: LinkState;
  /** True when the ticket already sits in a `done` status. */
  ticketDone: boolean;
  /**
   * GitHub's mergeability, when it has told us. `null` means unknown, which is
   * the common case: GitHub computes mergeability asynchronously and a webhook
   * delivery often carries null.
   */
  mergeable: boolean | null;
  checks: ChecksState;
  /** Hours since anything at all happened on the ticket or its pull request. */
  hoursIdle: number;
  /** True when the ticket has another pull request still open. */
  hasOtherOpenPr: boolean;
}

export type Verdict =
  /** The pull request merged but the ticket never moved. Report it; see below for why it is not fixed automatically. */
  | { kind: 'merged_not_done'; detail: string }
  /** Nothing is coming unless somebody acts: the pull request is sitting. */
  | { kind: 'merge_ready'; detail: string; verified: boolean }
  /** It cannot merge as it stands. That is work owed, not a queue. */
  | { kind: 'conflicting'; detail: string }
  /** Nothing to say. */
  | { kind: 'none' };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "26 hours" / "3 days", for a sentence a person reads at a glance. */
export function idleLabel(hours: number): string {
  const h = Math.max(0, Math.floor(hours));
  if (h < 48) return plural(h, 'hour');
  return plural(Math.floor(h / 24), 'day');
}

/**
 * What, if anything, to say about one ticket and its pull request.
 *
 * Order matters. A merged pull request is checked first because a ticket left
 * behind by a merge is wrong now, not merely idle. Conflicting comes before
 * merge-ready because a pull request that cannot merge is not waiting on a
 * reviewer, it is waiting on its author, and calling it merge-ready would send
 * the wrong person to it. That is the same distinction gate-stage.ts draws
 * between a check that is pending and one that failed.
 */
export function prVerdict(facts: PrFacts, stallAfterHours = STALL_AFTER_HOURS): Verdict {
  if (facts.link === 'merged') {
    if (facts.ticketDone) return { kind: 'none' };
    // A ticket with another pull request still open has not finished just
    // because one of them landed. This is not hypothetical: SQ-232 carries
    // merged links to #78 and #82, neither of which implements it. They were
    // attached by the old linker that linked every key a PR MENTIONED, the
    // bug #82 itself fixed. Reading either as "SQ-232 is done" would close a
    // ticket whose own pull request is still open and conflicting.
    if (facts.hasOtherOpenPr) return { kind: 'none' };
    return { kind: 'merged_not_done', detail: 'PR merged, ticket never closed' };
  }

  // A closed-without-merging pull request says nothing about the ticket: the
  // work may have moved to another PR, or been abandoned on purpose.
  if (facts.link !== 'open') return { kind: 'none' };
  if (facts.ticketDone) return { kind: 'none' };

  if (facts.mergeable === false) {
    return { kind: 'conflicting', detail: 'PR conflicts, needs a rebase' };
  }

  // A failing or unfinished check is the author's move and the gate stages
  // already report it. Raising it here as well would double-count a ticket that
  // is not stalled at all, merely mid-flight.
  if (facts.checks === 'failing' || facts.checks === 'pending') return { kind: 'none' };

  if (facts.hoursIdle < stallAfterHours) return { kind: 'none' };

  // `verified` separates what was proved from what was merely not contradicted.
  // With check events, this pull request is known green. Without them, all that
  // is known is that it is open and nothing has touched it, which is still worth
  // raising and must not be reported as if it were the stronger fact.
  const verified = facts.checks === 'passing';
  const age = idleLabel(facts.hoursIdle);
  return {
    kind: 'merge_ready',
    verified,
    detail: verified
      ? `PR green and mergeable, untouched ${age}`
      : `PR open and mergeable, untouched ${age}`,
  };
}

/**
 * The attention reasons a healthy claim answers (#316, SQ-1391).
 *
 * "Needs attention" is a list for a PERSON. A ticket an agent holds on a live
 * lease, with progress inside the quiet window, is being worked: its merged pull
 * request is the holder's to close out, its conflict the holder's to rebase, its
 * due date the holder's to hit. Listing it anyway was the complaint that opened
 * #316 ("it would not need my attention if it's claimed, being worked on,
 * healthy, not stale"), and it was measured: 4 of 22 merged_not_done rows on
 * 2026-09-30 were claimed within the hour.
 *
 * NOT here, on purpose:
 *   - awaiting_human / answered_needs_handback: somebody asked a person out
 *     loud, and holding a claim does not answer that question.
 *   - the claim verdicts themselves (expired_lease, stale_claim,
 *     at_risk_claim): an unhealthy claim is exactly what this list is for.
 *   - idle: its query already excludes claimed tickets.
 */
export const HEALTHY_CLAIM_ANSWERS: ReadonlySet<string> = new Set([
  'merged_not_done', 'merge_ready', 'conflicting', 'overdue',
]);

/**
 * Drop the rows a healthy claim answers. `healthyClaimed` holds the keys of
 * tickets whose claim verdict is `none` with a live claim; a key absent from it
 * keeps every row, so an unknown claim state never hides anything.
 */
export function withoutHealthyClaimed<T extends { key: string; reason: string }>(
  items: readonly T[], healthyClaimed: ReadonlySet<string>,
): T[] {
  return items.filter((it) => !(healthyClaimed.has(it.key) && HEALTHY_CLAIM_ANSWERS.has(it.reason)));
}
