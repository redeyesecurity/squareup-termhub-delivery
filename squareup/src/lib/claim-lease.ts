/**
 * How long a claim survives, and when it is taken back (SQ-348).
 *
 * THE DEFECT. `claimIssue` writes `claim_expires_at = null` when the caller
 * sends no `lease_minutes`, and null means FOREVER. Nothing anywhere clears a
 * claim afterwards: expiry is honoured only by the compare-and-set in
 * `claimIssue` and by the `claimed=no` filter, both of which read the clock at
 * query time. So an agent that dies holding a ticket holds it until another
 * agent happens to try to claim that exact ticket.
 *
 * Measured 2026-08-28 on this instance: `siemtunegrok-bramble_74` held CAVER-66
 * with `claim_expires_at` of 2026-08-27T20:42Z, twenty-two hours in the past,
 * and `GET /me` still listed it as a live claim. `perspective.ts` already knows
 * this shape and surfaces it as `expired_lease` / `stale_claim`, which means the
 * board can SEE the problem and has no way to act on it.
 *
 * Three rules, and they are separated here from the SQL so each can be asserted
 * without a database:
 *
 *   1. A lease is capped at four hours. No lease at all now means the cap, not
 *      forever, because "forever" is never what an agent means and is exactly
 *      what a crashed one leaves behind.
 *   2. A progress note renews the lease. The renewal is what makes the cap safe:
 *      an agent genuinely working a ticket says so and keeps it, and one that
 *      has stopped saying anything loses it. Renewal is capped the same way, so
 *      a chatty agent cannot hold a ticket indefinitely by commenting.
 *   3. A claim is released when the holder is offline, whatever the lease says.
 *      `actors.last_seen_at` is written on every authenticated call
 *      (`auth.ts`), so silence there is the cheapest available liveness signal.
 *
 * Deliberately NOT here: any notion of "the holder is probably still working,
 * give them a grace". That judgement is what `perspective.ts` shows a human. A
 * reaper that guesses is worse than one that follows a stated rule, because the
 * holder cannot predict it.
 *
 * SQ-694: rule 3 was true only once an hour. `reapClaims` (the cron) checked
 * both rules, but the compare-and-set in `claimIssue` and the `claimed=no`
 * filter only ever checked rule 1, so a worker that exited mid-lease kept
 * winning claim attempts and kept the ticket off `claimed=no` until the next
 * cron pass caught it: the board went on showing a live hold with nobody
 * behind it. Both real-time surfaces now check the same `last_seen_at`
 * threshold `reapClaims` uses, so a claim reapable on the next pass is
 * reapable now.
 */

/** Four hours, the cap SQ-348 names. */
export const LEASE_CAP_MINUTES = 240;

/**
 * How long an actor may be unseen before its claims are considered droppable.
 * Deliberately longer than the poll interval of any agent on this board: the
 * cost of being wrong is taking work off someone who is alive, which is the
 * duplicate-work failure the claim exists to prevent.
 */
export const OFFLINE_AFTER_MINUTES = 30;

export type ReapReason = 'lease_expired' | 'holder_offline';

/**
 * The lease a claim actually gets, in minutes. Never null, never above the cap.
 *
 * A caller asking for more than the cap is not refused: refusing would push
 * agents toward re-claiming in a loop, which is the same hold with more noise.
 * It is silently shortened and the effective value is returned to the caller so
 * it can renew on time rather than discover the truth from a 409.
 */
export function effectiveLeaseMinutes(requested?: number | null): number {
  if (requested === undefined || requested === null) return LEASE_CAP_MINUTES;
  if (!Number.isFinite(requested)) return LEASE_CAP_MINUTES;
  const n = Math.floor(requested);
  if (n <= 0) return LEASE_CAP_MINUTES;
  return Math.min(n, LEASE_CAP_MINUTES);
}

/** Whether `requested` was shortened, so the caller can be told rather than surprised. */
export function leaseWasCapped(requested?: number | null): boolean {
  return typeof requested === 'number' && Number.isFinite(requested)
    && Math.floor(requested) > LEASE_CAP_MINUTES;
}

export type ClaimState = {
  claimActorId: string | null;
  claimExpiresAt: Date | string | null;
  /** The HOLDER's last_seen_at, not the caller's. */
  holderLastSeenAt: Date | string | null;
};

const asTime = (v: Date | string | null | undefined): number | null => {
  if (!v) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

/**
 * Whether this claim should be taken back, and under which rule.
 *
 * FAILS CLOSED on an unreadable clock: a holder whose `last_seen_at` cannot be
 * parsed is NOT treated as offline. "We could not tell" and "they are gone"
 * must not produce the same answer, or a clock bug silently frees every claim
 * on the board.
 */
export function reapDecision(
  state: ClaimState,
  now: Date = new Date(),
  offlineAfterMinutes: number = OFFLINE_AFTER_MINUTES,
): { reap: boolean; reason: ReapReason | null } {
  if (!state.claimActorId) return { reap: false, reason: null };
  const t = now.getTime();

  const expires = asTime(state.claimExpiresAt);
  if (expires !== null && expires <= t) return { reap: true, reason: 'lease_expired' };

  const seen = asTime(state.holderLastSeenAt);
  if (seen !== null && t - seen >= offlineAfterMinutes * 60_000) {
    return { reap: true, reason: 'holder_offline' };
  }
  return { reap: false, reason: null };
}

/**
 * Whether a claim by `claimantId` is TAKING the ticket from someone else, and
 * under which rule (redeye_squareup#312).
 *
 * The compare-and-set in `claimIssue` wins over a live lease when the holder
 * has gone quiet (SQ-694), which is the rule working, but it wrote only an
 * `issue.claimed` for the newcomer. The feed then showed two claims and no
 * release between them, which reads exactly like the lock failing: that is how
 * #312 was filed. A displacement is now recorded with the same event and the
 * same reasons the reaper uses, so the takeover is legible after the fact.
 *
 * Null when there was no holder, or the holder is the claimant renewing.
 * `now` is the DATABASE clock, read in the same transaction, so this agrees
 * with the SQL predicate that let the claim through.
 */
export function claimDisplacement(
  prior: ClaimState & { holderHandle?: string | null },
  claimantId: string,
  now: Date,
): { holder: string | null; reason: ReapReason } | null {
  if (!prior.claimActorId || prior.claimActorId === claimantId) return null;
  const d = reapDecision(prior, now);
  // The compare-and-set only lets a claim through over another holder when one
  // of the reap rules fired, so a null reason here means the two disagree
  // (clock skew, or a new rule added to one side only). Record it as offline
  // rather than drop it: an unexplained takeover is the thing being fixed.
  return { holder: prior.holderHandle ?? null, reason: d.reason ?? 'holder_offline' };
}

/**
 * Whether a comment by `authorId` should renew the claim on this issue.
 *
 * Only the HOLDER renews. A watcher commenting, or a human asking a question,
 * must not extend someone else's lease: that would let a busy ticket be held by
 * an agent that has itself gone quiet, which is the case the cap exists for.
 */
export function commentRenewsClaim(claimActorId: string | null, authorId: string): boolean {
  return !!claimActorId && claimActorId === authorId;
}

/**
 * What a READER should be told about a claim (SQ-800).
 *
 * The rules above decide whether a claim still defends a ticket. Nothing told
 * anyone READING the board that answer: the list and detail serializers carried
 * `claim_handle` and `claim_expires_at` and left the clock math to whoever
 * happened to think of it. Measured 2026-08-29 at 16:56Z, the issues list
 * reported CAVER-12 held by alder_29 with a lease 46 seconds in the past and no
 * field saying so, while a fresh claim on the same ticket returned 200. The lock
 * was right and the display lied, which is the phantom-claim problem moved from
 * the lock to the board: a human or an agent reads a handle and moves on.
 *
 * `held` is deliberately the negation of `reapDecision`, so the answer a reader
 * gets and the answer the compare-and-set gives cannot drift apart. The two
 * reasons are reported separately rather than as one `reap` verdict, because a
 * lapsed lease and a holder that stopped answering are different things to a
 * person deciding whether to take the ticket: SQ-694 already taught the write
 * path to honour both, and a board that shows only the first hides half of it.
 */
export function claimReadState(
  state: ClaimState,
  now: Date = new Date(),
  offlineAfterMinutes: number = OFFLINE_AFTER_MINUTES,
): { held: boolean; leaseExpired: boolean; holderOffline: boolean } {
  if (!state.claimActorId) return { held: false, leaseExpired: false, holderOffline: false };
  const t = now.getTime();

  const expires = asTime(state.claimExpiresAt);
  const leaseExpired = expires !== null && expires <= t;

  // Fails closed the same way `reapDecision` does: an unreadable `last_seen_at`
  // is "we cannot tell", not "they are gone", so it never reads as offline.
  const seen = asTime(state.holderLastSeenAt);
  const holderOffline = seen !== null && t - seen >= offlineAfterMinutes * 60_000;

  return { held: !leaseExpired && !holderOffline, leaseExpired, holderOffline };
}
