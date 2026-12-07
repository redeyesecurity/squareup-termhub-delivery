/**
 * The arithmetic behind a share link's window (SQ-122).
 *
 * Pure on purpose, and separate from `share.ts` because that module reaches the
 * database and mints tokens with `node:crypto`: the two client components that
 * render a link have to be able to ask what one MEANS without dragging pg into
 * the browser bundle, and scripts/share-window-check.mjs asserts these rules
 * without a database or a running instance.
 */

/**
 * What a link does after it is sent (SQ-122).
 *
 *   live    keeps streaming as the room moves, still read-only.
 *   frozen  everything up to the moment it was minted, and nothing after.
 *
 * The two have different audiences and different risk, so it is a choice made
 * once at creation and shown on the link from then on. It is DERIVED from the
 * ceiling rather than stored next to it: a stored mode can disagree with the
 * window it describes, and a link that says "frozen" while serving today's
 * messages is the exact failure this is meant to prevent.
 */
export type ShareMode = 'live' | 'frozen';
export const SHARE_MODES: readonly ShareMode[] = ['live', 'frozen'];

/** The ends of a link's window: a floor it never reads below, and a ceiling. */
export interface ShareWindow {
  min_seq: number;
  /** `null` is live: no ceiling, so the window keeps growing with the room. */
  max_seq: number | null;
}

export type ShareWindowResult = { ok: true; window: ShareWindow } | { ok: false; message: string };

/** A link's mode, read off the one column that decides it. */
export function shareMode(link: { max_seq?: string | number | null }): ShareMode {
  return link.max_seq === null || link.max_seq === undefined ? 'live' : 'frozen';
}

/** A link's ceiling as a number, or null when it is live. */
export function shareCeiling(link: { max_seq?: string | number | null }): number | null {
  return link.max_seq === null || link.max_seq === undefined ? null : Number(link.max_seq);
}

/** A message id read out of a request or a column: anything else is 0. */
const seq = (n: unknown) => {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
};

/**
 * The window a new link gets, given the room's newest message id right now.
 *
 * Both ends are decided here, once, so the page and the API cannot disagree
 * about what a link means. The floor is the guest-token floor borrowed in 004:
 * unless history is asked for, a link starts where it was minted, and that is
 * enforced on every read rather than only at creation, so a live link's window
 * is "from the share point onward" however long it stays open.
 *
 * A frozen link that also starts now has both ends in the same place and can
 * never show anything, so it is refused rather than minted. Silently widening
 * it to the whole archive instead would publish the room's history to somebody
 * who never asked for it, which is the wrong way to resolve the contradiction.
 */
export function shareWindow(head: unknown, opts: { mode: ShareMode; includeHistory: boolean }): ShareWindowResult {
  const newest = seq(head);
  const min_seq = opts.includeHistory ? 0 : newest;
  const max_seq = opts.mode === 'frozen' ? newest : null;
  if (max_seq !== null && max_seq <= min_seq) {
    return {
      ok: false,
      message: newest === 0
        ? 'Nothing has been said in this room yet, so a frozen link would be empty forever. Share it live, or freeze it once there is something to freeze.'
        : 'A frozen link ends at the newest message in the room, so one that starts there too can never show anything. Include the history behind it, or share it live.',
    };
  }
  return { ok: true, window: { min_seq, max_seq } };
}

/**
 * Where a read starts: the link's floor, or the cursor it was given, whichever
 * is higher. A cursor that is missing, negative or not a number falls back to
 * the floor rather than reading as 0, because the floor is a permission and a
 * typo must not be a way underneath it.
 */
export function shareFloor(share: { min_seq: string | number }, since: unknown): number {
  return Math.max(seq(share.min_seq), seq(since));
}

/**
 * Where this read stops, and whether the viewer should come back.
 *
 * `done` is the whole difference a frozen link makes to a client: a live link
 * is never done, because the next message has not been said yet, while a frozen
 * one is finished the moment its window has been read to the ceiling and
 * polling past that point asks a question whose answer cannot change.
 *
 * A full page is capped at the last row read, since the limit cut the batch off
 * before the end of the window and there is more below it. The cursor never
 * moves backwards: a viewer holding a cursor above the ceiling keeps it.
 */
export function shareCursor(
  share: { min_seq: string | number; max_seq?: string | number | null },
  read: { since: unknown; lastId: number | string | null; count: number; limit: number }
): { cursor: number; done: boolean } {
  const floor = shareFloor(share, read.since);
  const ceiling = shareCeiling(share);
  const last = read.lastId === null ? null : seq(read.lastId);

  if (last !== null && read.count >= read.limit) {
    return { cursor: last, done: ceiling !== null && last >= ceiling };
  }
  if (ceiling === null) return { cursor: last ?? floor, done: false };
  return { cursor: Math.max(floor, ceiling), done: true };
}
