/**
 * A resolution that means "not built" must not land in a status that means
 * "built" (SQ-1338). CAVER-742 and its thirteen children were closed as
 * duplicates of CAVER-760, each with `resolution: duplicate` and a clear
 * comment, and transitioned to Done. Done and Closed share the `done` category,
 * so every roll-up was right, and the board still showed an epic reading Done
 * for work nobody had started, because the status is the half that renders
 * and the resolution is the half nobody sees at a glance.
 *
 * Pure and import-free on purpose, like epic-rollup.ts: the decision takes the
 * target status, the resolution and the project's done-category statuses, so a
 * plain node check can pin it without the database layer.
 */

/** Resolutions that say the work was set aside, not delivered. Matched after
 *  `normaliseResolution`, so `Won't do`, `wont_do` and `WONTDO` are one word. */
export const NOT_DELIVERED = new Set([
  'duplicate', 'dupe', 'moved', 'superseded', 'parked', 'paused', 'obsolete',
  'wont_do', 'wontdo', 'wont_fix', 'wontfix', 'not_needed', 'invalid', 'decided',
  'no_such_pack', 'cancelled', 'canceled', 'rejected', 'withdrawn', 'declined',
]);

/** The status a set-aside outcome belongs in, when the project has one. */
export const SET_ASIDE_STATUS = 'closed';

/**
 * Every status NAME that means set aside rather than shipped. `Closed` is the
 * one suggested; `Cancelled` is what a person reaches for when the work was
 * stopped on purpose, and refusing it for a cancelled resolution told Matt a
 * cancellation had shipped (#318, CAVER-929).
 */
export const SET_ASIDE_STATUSES: ReadonlySet<string> = new Set([SET_ASIDE_STATUS, 'cancelled', 'canceled']);

export function normaliseResolution(r: string | null | undefined): string {
  return (r ?? '').trim().toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

export function isNotDelivered(resolution: string | null | undefined): boolean {
  return NOT_DELIVERED.has(normaliseResolution(resolution));
}

export interface StatusShape { name: string; category: string }

export interface Mismatch { code: 'resolution_status_mismatch'; message: string; expected: string }

/**
 * Null when the pair is fine. A mismatch when the target status is in the
 * `done` category, the resolution is a set-aside one, and the project has a
 * different done-category status for it (`Closed` by preference, else any other
 * done-category status). A project whose only done status IS the target has
 * nowhere else to put it, so nothing is refused there.
 */
export function resolutionMismatch(target: StatusShape, resolution: string | null | undefined, doneStatuses: readonly StatusShape[]): Mismatch | null {
  if (target.category !== 'done' || !isNotDelivered(resolution)) return null;
  const others = doneStatuses.filter((s) => s.category === 'done' && s.name.toLowerCase() !== target.name.toLowerCase());
  if (!others.length) return null;
  const closed = others.find((s) => s.name.toLowerCase() === SET_ASIDE_STATUS) ?? others[0];
  if (SET_ASIDE_STATUSES.has(target.name.toLowerCase())) return null;
  return {
    code: 'resolution_status_mismatch',
    expected: closed.name,
    message: `resolution "${resolution}" means the work was set aside, and "${target.name}" means it shipped. Use status "${closed.name}" for it (or drop the resolution if it really shipped). Nothing was changed.`,
  };
}
