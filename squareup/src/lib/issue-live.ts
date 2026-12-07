/**
 * What an open ticket page does when the ticket moves under it (SQ-79).
 *
 * Pure and separate from the component because every way this goes wrong is
 * silent. Acting twice on one cursor redraws the page in a loop and reads as a
 * flickering bug with no error anywhere; ignoring a cursor leaves the page
 * frozen, which is the thing being fixed; and applying one while somebody is
 * mid-edit remounts the form and eats what they typed, which they will read as
 * the save having failed. None of the three throws, so none of the three shows
 * up without a check that asserts them.
 */

export type LiveAction =
  /** Already acted on. An EventSource replays from its URL after any blip. */
  | 'ignore'
  /** Redraw now. */
  | 'apply'
  /** Real, newer, and would land on unsaved input. Wait to be asked. */
  | 'hold';

/**
 * Compare two `squareup.events` cursors. They are bigserial values carried as
 * strings, so this compares them as integers rather than as text: '9' is not
 * newer than '10', and a fleet that writes a lot of events is not a reason for
 * a page to start deciding wrongly.
 */
export function compareCursors(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function liveAction(
  { since, seen, editing }: { since: string; seen: string; editing: boolean }
): LiveAction {
  if (compareCursors(since, seen) <= 0) return 'ignore';
  return editing ? 'hold' : 'apply';
}

/**
 * Does a render at `rendered` already contain everything held back at `seen`?
 *
 * Asked on every render, so a held change clears whatever applied it: this
 * page's own redraw, or the redirect after the reader saved their edit. Held
 * changes that never clear leave a prompt to show something already on screen.
 */
export function holdSettledBy(rendered: string, seen: string): boolean {
  return compareCursors(rendered, seen) >= 0;
}
