/**
 * How far through the running sprint work the board actually is (#88).
 *
 * Pure on purpose, and in its own file rather than beside the query in
 * perspective.ts, because perspective.ts imports the database layer and so
 * cannot be loaded by a plain node check script. Same split as vcs-refs.ts
 * against vcs-link.ts: the half worth testing has no imports at all.
 *
 * Two decisions live here, and both exist because getting them wrong produces a
 * number that looks authoritative and is not:
 *
 * 1. ACTIVE ONLY. A future sprint is queued work and a completed one is history.
 *    Counting either moves the figure without anybody doing anything, which is
 *    the fastest way to make a headline number ignorable.
 * 2. POINTS WHEN THERE ARE ANY, issues otherwise, and the caller is told which.
 *    The two disagree regularly. A sprint sitting at 5 of 6 issues can hold most
 *    of its weight in the one that is left, so an unlabelled percentage is the
 *    wrong number about half the time.
 *
 * Sprints belong to projects, so more than one can be active at once. Those are
 * summed rather than averaged: two sprints of very different size should not
 * count equally, and a mean of percentages would let a tiny finished sprint
 * cancel out a large untouched one.
 */

/** The shape this needs from a sprint row. `SprintLine` satisfies it. */
export interface SprintProgressInput {
  state: 'active' | 'future' | 'completed';
  total: number;
  done: number;
  points: number;
  done_points: number;
}

export interface SprintProgress {
  /** How many active sprints went into this. Zero means nothing is running. */
  active: number;
  /** What the figure counts, or null when there is nothing to count. */
  measure: 'points' | 'issues' | null;
  done: number;
  total: number;
  /** Items in the active set not yet done, whatever the measure (SQ-1335). */
  open: number;
  /** Null rather than 0 when undefined, so the caller shows a dash, not "0%". */
  percent: number | null;
}

export function activeSprintProgress(lines: readonly SprintProgressInput[]): SprintProgress {
  const active = lines.filter((s) => s.state === 'active');
  if (!active.length) return { active: 0, measure: null, done: 0, total: 0, open: 0, percent: null };

  const sum = (pick: (s: SprintProgressInput) => number) => active.reduce((n, s) => n + (pick(s) || 0), 0);
  const points = sum((s) => s.points);
  // Points win when the active set has any at all. A mixed set, one sprint
  // estimated and one not, still reads in points: switching to issue count
  // there would silently drop the estimates that exist.
  const byPoints = points > 0;
  const total = byPoints ? points : sum((s) => s.total);
  const done = byPoints ? sum((s) => s.done_points) : sum((s) => s.done);
  const items = sum((s) => s.total);
  const open = Math.max(0, items - sum((s) => s.done));

  // An active sprint holding nothing is a real state, and it has no
  // percentage. Reporting 0% there would read as "started, nothing done"
  // when the truth is "started, nothing in it".
  let percent = total > 0 ? Math.round((done / total) * 100) : null;
  // THE FIGURE CANNOT READ FULL WITH WORK OUTSTANDING (SQ-1335). Points only
  // see pointed items, so when every open item is unpointed the points figure
  // is 100% and wrong: CAVER S10 read 100 with 18 open. The lower of the two
  // measures is the honest headline, and rounding may not carry 99.6 to 100
  // either, because "done" is the one reading nobody double-checks.
  if (percent !== null && byPoints && items > 0) {
    percent = Math.min(percent, Math.round(((items - open) / items) * 100));
  }
  if (percent === 100 && open > 0) percent = 99;

  return {
    active: active.length,
    measure: byPoints ? 'points' : 'issues',
    done,
    total,
    open,
    percent,
  };
}
