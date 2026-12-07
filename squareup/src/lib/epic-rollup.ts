/**
 * The child rollup for an epic: the numbers behind the compact strip on an epic
 * ticket (issue #225). Pure and import-free on purpose, same split as
 * burndown.ts, so a plain node check can exercise it without the database layer.
 *
 * Everything here is a count of the epic's direct children as they stand now.
 * The over-time view is the burndown next to it, reconstructed from the event
 * stream; this half is only the snapshot, and the two answer different
 * questions on purpose: "where does it stand" and "is it burning down in time".
 */
import type { StatusCategory } from './types.ts';

/** The little a child needs to be counted. Matches what the ticket page loads. */
export interface RollupChild {
  status_category: StatusCategory;
  status_name: string;
  /** node-postgres returns a Postgres `numeric` as a STRING, so at runtime this
   *  is `"5.0"` even though the column is numeric. It was declared `number`
   *  and `+=` concatenated silently: an epic read `0 / 05.08.08.05...0000000 pts`
   *  (SQ-1339, #296). Declared as what the driver delivers, coerced below. */
  story_points: number | string | null;
}

/** One ordered slice of the status breakdown, shaped for `WorkflowBar`. */
export interface RollupSlice {
  name: string;
  count: number;
  category: StatusCategory;
}

export interface EpicRollup {
  total: number;
  done: number;
  /** Children whose status NAME is a blocked one, counted separately because a
   *  blocked ticket still sits in the todo or in-progress category and would
   *  otherwise hide inside it. */
  blocked: number;
  totalPoints: number;
  donePoints: number;
  /** Present only when at least one child carries an estimate. */
  hasPoints: boolean;
  /** todo, in_progress, done in that fixed order, empties dropped. */
  slices: RollupSlice[];
}

const CATEGORY_ORDER: StatusCategory[] = ['todo', 'in_progress', 'done'];
const CATEGORY_LABEL: Record<StatusCategory, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  done: 'Done',
};

/** A status name counts as blocked when it reads as blocked, case-insensitively. */
export function isBlockedName(name: string): boolean {
  return /blocked|on hold/i.test(name);
}

export function epicRollup(children: readonly RollupChild[]): EpicRollup {
  const byCat = new Map<StatusCategory, number>();
  let done = 0;
  let blocked = 0;
  let totalPoints = 0;
  let donePoints = 0;
  let hasPoints = false;

  for (const c of children) {
    byCat.set(c.status_category, (byCat.get(c.status_category) ?? 0) + 1);
    // `|| 0` so bad data lands on 0 instead of turning the whole sum into NaN.
    const pts = Number(c.story_points ?? 0) || 0;
    if (c.story_points !== null) hasPoints = true;
    totalPoints += pts;
    if (c.status_category === 'done') {
      done += 1;
      donePoints += pts;
    } else if (isBlockedName(c.status_name)) {
      // Only a live ticket can be blocked; a done one that once said blocked is done.
      blocked += 1;
    }
  }

  const slices: RollupSlice[] = CATEGORY_ORDER
    .map((cat) => ({ name: CATEGORY_LABEL[cat], count: byCat.get(cat) ?? 0, category: cat }))
    .filter((s) => s.count > 0);

  return {
    total: children.length,
    done,
    blocked,
    totalPoints,
    donePoints,
    hasPoints,
    slices,
  };
}
