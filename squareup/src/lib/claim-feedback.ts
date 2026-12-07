/**
 * What the Claim button says when a claim does not go through (SQ-77).
 *
 * Pure on purpose, and in its own file rather than beside claimAction in
 * actions.ts, because that file is a `'use server'` module that imports the
 * database layer and so cannot be loaded by a plain node check script. Same
 * split as sprint-scope.ts against model.ts and gate-stage.ts against the
 * webhook receiver: the half worth testing has no imports at all.
 *
 * WHY THIS EXISTS. The claim is a compare-and-set, so losing it is the normal
 * outcome for everyone except the winner, and the API has always said so: a 409
 * naming the holder, or a refusal code from the sprint-scope lock. The button
 * threw all of that away:
 *
 *     const result = await claimIssue(key, actor.id, lease).catch(() => null);
 *
 * A thrown refusal became `null`, `null` is falsy, and the action redirected to
 * the same page with no message. A human who clicked Claim on a ticket outside
 * the active sprint got a page that reloaded, looked identical, and was still
 * unclaimed. Nothing on screen said the server had refused, so the honest
 * reading was that the button was broken, and the next move was to click it
 * again. An agent hitting /api/v1 gets the reason; the person sitting in front
 * of the same lock got less than the machine did.
 *
 * Three decisions live here:
 *
 * 1. EVERY OUTCOME SAYS SOMETHING. Won is the only silent one. Lost, refused
 *    and unrecognised all produce a sentence, so there is no path where the
 *    page reloads unchanged and leaves the click unexplained.
 * 2. THE LOST RACE SAYS WHETHER TO WAIT. Naming the holder is not enough to
 *    act on. A claim with no lease is theirs until they release it and waiting
 *    is pointless; a claim with a lease frees itself at a time we can name.
 *    Those are different answers to "should I try again", so they are
 *    different sentences.
 * 3. THE UI TEXT IS NOT THE API TEXT. The sprint-scope refusal tells an API
 *    caller to send `{"override_sprint": true, ...}`, which is useless advice
 *    to somebody holding a mouse. The codes are shared, the wording is not.
 */

/** The holder of a claim we lost, as the compare-and-set reports them. */
export interface ClaimHolder {
  handle?: string | null;
  display_name?: string | null;
  claim_at?: string | null;
  claim_expires_at?: string | null;
}

/**
 * What happened when the button was pressed.
 *
 * `lost` is the compare-and-set returning `{ ok: false }`: the ticket exists,
 * the claim was legal, somebody else holds it. `refused` is a thrown HttpError:
 * the claim never reached the compare-and-set at all.
 */
export type ClaimAttempt =
  | { kind: 'won' }
  | { kind: 'lost'; holder?: ClaimHolder | null }
  | { kind: 'refused'; code: string; message?: string | null };

/** How the holder is named when we have no handle for them. */
const SOMEBODY = 'another actor';

const holderName = (holder: ClaimHolder | null | undefined): string =>
  holder?.handle?.trim() || holder?.display_name?.trim() || SOMEBODY;

/**
 * A lease expiry as a plain phrase, or null when there is no usable date.
 *
 * Relative rather than a timestamp: the message is built on the server and read
 * in a browser that may be in a different timezone, and "in about 4 hours" does
 * not need the two to agree. Coarse on purpose, since the only decision it
 * feeds is whether waiting is worth it.
 */
export function leasePhrase(expiresAt: string | null | undefined, now: Date = new Date()): string | null {
  if (!expiresAt) return null;
  const at = new Date(expiresAt).getTime();
  if (!Number.isFinite(at)) return null;
  const mins = Math.round((at - now.getTime()) / 60000);
  if (mins <= 0) return 'expired';
  if (mins < 60) return `in ${mins} minute${mins === 1 ? '' : 's'}`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `in about ${hrs} hour${hrs === 1 ? '' : 's'}`;
  const days = Math.round(hrs / 24);
  return `in about ${days} day${days === 1 ? '' : 's'}`;
}

/**
 * The sentence to put in front of the person who pressed Claim, or null when
 * the claim succeeded and there is nothing to explain.
 *
 * `key` is the issue key, so the message stands on its own if it is ever read
 * somewhere other than that ticket's page.
 */
export function claimFeedback(key: string, attempt: ClaimAttempt, now: Date = new Date()): string | null {
  if (attempt.kind === 'won') return null;

  if (attempt.kind === 'lost') {
    const who = holderName(attempt.holder);
    const lease = leasePhrase(attempt.holder?.claim_expires_at, now);
    const head = `${key} is already claimed by ${who}.`;
    // An expired lease does not release the claim, it stops defending it, so
    // the next claim wins. Saying "try again" is the whole point of separating
    // this case: the holder still shows on the ticket and looks like a wall.
    if (lease === 'expired') {
      return `${head} Their lease has run out, so the claim no longer defends the ticket: press Claim again and you win it.`;
    }
    if (lease) {
      return `${head} Their lease runs out ${lease}, and the ticket is claimable again from then.`;
    }
    return `${head} There is no lease on it, so it stays theirs until they release it or an admin breaks the claim.`;
  }

  switch (attempt.code) {
    case 'not_in_active_sprint':
      // Deliberately not the API's wording: it tells the caller to send JSON.
      return `${key} is not in the active sprint, so it is not the work in front of the fleet today. Ask the PM to pull it into the active sprint, or pick something already in it.`;
    case 'override_needs_reason':
      return `Claiming ${key} from outside the active sprint has to be recorded with a reason, and this claim carried none.`;
    case 'issue_not_found':
      return `There is no issue ${key} to claim. It may have been moved or deleted since this page loaded.`;
    default:
      // An unrecognised code still says something. Falling through to silence
      // here would put back the exact bug this module exists to close, and a
      // code the reader can quote is worth more than a shrug.
      return attempt.message?.trim()
        ? `${key} could not be claimed: ${attempt.message.trim()}`
        : `${key} could not be claimed (${attempt.code}).`;
  }
}
