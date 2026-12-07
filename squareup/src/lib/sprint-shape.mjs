/**
 * A sprint's four segments, for the pie beside the headline percentage (#162).
 *
 * One percentage cannot say WHY it is low. On 2026-08-30 the CAVER sprint read
 * 0% by points while 32 of its 64 points were already in flight and only 8
 * items were genuinely unstarted. "Nothing has landed yet" and "nothing has
 * been started" want opposite responses from a PM, and the card rendered them
 * identically.
 *
 * Plain .mjs, matching infra/backups-config.mjs and scripts/lib/backup-key.mjs,
 * so scripts/sprint-shape-check.mjs drives the REAL function rather than a
 * reimplementation of it that can drift.
 */

/** @typedef {'done'|'in_progress'|'blocked'|'todo'} SegmentKey */

const LABEL = {
  done: 'Complete',
  in_progress: 'In progress',
  blocked: 'Blocked',
  todo: 'Not started',
};

export const SEGMENT_ORDER = ['done', 'in_progress', 'blocked', 'todo'];

/**
 * Weighted the SAME way the headline percentage is: by points when the sprint
 * has any, by issue count when it has none. If the pie used one basis and the
 * number beside it used the other, one card would state two different truths,
 * which is the confusion this exists to remove.
 *
 * "Not started" is DERIVED as the remainder, never counted. That way the
 * segments always fill the circle: a status in no category, or an issue counted
 * twice, shows up as a wrong slice instead of silently shrinking the pie.
 */
export function sprintShape(s) {
  const byPoints = (s.points ?? 0) > 0;
  const total = byPoints ? s.points : s.total;

  const done = byPoints ? s.done_points : s.done;
  const blocked = byPoints ? s.blocked_points : s.blocked;

  // For POINTS the SQL already excludes Blocked from in_progress_points. For the
  // issue count it cannot, because `Blocked` carries the `in_progress` CATEGORY
  // (position 200), so it must be subtracted here or a blocked issue is drawn
  // twice: once as blocked and once as progressing.
  const inProg = byPoints
    ? (s.in_progress_points ?? 0)
    : Math.max(0, (s.in_progress ?? 0) - (s.blocked ?? 0));

  const todo = Math.max(0, total - done - blocked - inProg);

  return {
    byPoints,
    total,
    segments: [
      ['done', done],
      ['in_progress', inProg],
      ['blocked', blocked],
      ['todo', todo],
    ].map(([key, value]) => ({
      key,
      label: LABEL[key],
      value,
      // Rounded for DISPLAY only. Arc angles must come from the raw value or
      // four roundings drift and leave a hairline gap in the circle.
      pct: total > 0 ? Math.round((value / total) * 100) : 0,
    })),
  };
}
