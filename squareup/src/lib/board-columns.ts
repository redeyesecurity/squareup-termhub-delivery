/**
 * One set of kanban columns out of several projects' workflows (SQ-352).
 *
 * Pure, and in its own file rather than beside the query in perspective.ts,
 * because perspective.ts imports the database layer and so cannot be loaded by
 * a plain node check script. Same split as sprint-selection.ts and vcs-refs.ts:
 * the half worth testing has no imports at all.
 *
 * A status row belongs to ONE project and the workflow is configurable, so
 * "In Progress" is several rows with different ids, positions and colours. A
 * cross-project board has to decide three things about that, and each of them
 * fails quietly:
 *
 * 1. IDENTITY. A column is its name, compared case-insensitively, which is the
 *    same rule the Perspective workflow bar already uses to collapse slices.
 *    Ids cannot work: no two projects share one.
 * 2. ORDER. Not min(position), which is what a `group by` reaches for first and
 *    which can put the merged board in an order NO project agrees with. Given
 *    Open/Review/Done and Open/Triage/Review/Done, Review and Triage both hold
 *    min position 1, and the tie is settled by something that is not the
 *    workflow. The order here is instead a topological sort of "A comes before
 *    B in some project's workflow", so whenever the projects that hold both
 *    agree, the merged board agrees with them.
 * 3. REACH. A column that only some projects have is still a column, because
 *    the work sitting in it has to be somewhere. It carries the projects whose
 *    workflow contains it, so the board can refuse a drop that the API would
 *    reject with `status_not_found` rather than discovering it on the wire.
 */

/** The shape this needs from a status row. One row per project per column. */
export interface ColumnInput {
  project_key: string;
  name: string;
  category: string;
  position: number;
  color: string;
}

export interface MergedColumn {
  /** The column's identity across projects: its name, lowercased. */
  id: string;
  name: string;
  category: string;
  color: string;
  /** Project keys whose workflow holds this column, sorted. A drop is only legal into one of these. */
  projects: string[];
}

/**
 * Workflow order of the categories, used only where the projects themselves
 * leave the order open. Listed least-final first: a column no project's
 * ordering constrains should land before the done pile, not after it.
 */
const CATEGORY_RANK: Record<string, number> = { todo: 0, in_progress: 1, done: 2 };
const rankOf = (category: string) => CATEGORY_RANK[category] ?? 1;

interface Draft {
  id: string;
  /** Every row that spells this column, in input order. */
  rows: ColumnInput[];
}

/**
 * Merge each project's workflow into one ordered set of columns.
 *
 * Deterministic for a given input, including when the projects contradict each
 * other: two workflows can genuinely disagree about whether Blocked comes
 * before or after In Review, which is a cycle, and a board that dropped a
 * column or looped over one would be worse than a board that picks an order.
 * The cycle is broken at its lowest-ranked column and the sort carries on, so
 * every column is emitted exactly once whatever the input.
 */
export function mergeColumns(statuses: readonly ColumnInput[]): MergedColumn[] {
  const drafts = new Map<string, Draft>();
  for (const s of statuses) {
    const id = s.name.trim().toLowerCase();
    if (!id) continue;
    const draft = drafts.get(id) ?? { id, rows: [] };
    draft.rows.push(s);
    drafts.set(id, draft);
  }
  if (!drafts.size) return [];

  // "A comes before B somewhere". A project's own workflow is a TOTAL order, so
  // every pair in it is an edge, not just the adjacent ones: encoding only the
  // neighbours would let a column another project inserts between them slide
  // past the pair entirely.
  const after = new Map<string, Set<string>>();
  for (const id of drafts.keys()) after.set(id, new Set());
  const byProject = new Map<string, ColumnInput[]>();
  for (const s of statuses) {
    if (!s.name.trim()) continue;
    const held = byProject.get(s.project_key) ?? [];
    held.push(s);
    byProject.set(s.project_key, held);
  }
  for (const rows of byProject.values()) {
    const ordered = [...rows].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const from = ordered[i].name.trim().toLowerCase();
        const to = ordered[j].name.trim().toLowerCase();
        if (from !== to) after.get(from)!.add(to);
      }
    }
  }

  const indegree = new Map<string, number>();
  for (const id of drafts.keys()) indegree.set(id, 0);
  for (const targets of after.values()) {
    for (const to of targets) indegree.set(to, (indegree.get(to) ?? 0) + 1);
  }

  // Where the projects leave the order open, fall back to roughly where the
  // column sits in a workflow: its category, then its mean position. Mean and
  // not min, because min answers "the earliest any project puts it" and the
  // question here is "where does it usually sit".
  const key = (id: string) => {
    const rows = drafts.get(id)!.rows;
    const mean = rows.reduce((sum, r) => sum + r.position, 0) / rows.length;
    return { rank: rankOf(categoryOf(rows)), mean, id };
  };
  const cmp = (a: string, b: string) => {
    const ka = key(a);
    const kb = key(b);
    return ka.rank - kb.rank || ka.mean - kb.mean || ka.id.localeCompare(kb.id);
  };

  const out: MergedColumn[] = [];
  const remaining = new Set(drafts.keys());
  while (remaining.size) {
    const ready = [...remaining].filter((id) => (indegree.get(id) ?? 0) === 0).sort(cmp);
    // Nothing ready means the projects contradict each other. Break the cycle
    // at the column that would have come first anyway, rather than stopping and
    // leaving the rest of the board unrendered.
    const next = ready.length ? ready[0] : [...remaining].sort(cmp)[0];
    remaining.delete(next);
    for (const to of after.get(next)!) {
      if (remaining.has(to)) indegree.set(to, (indegree.get(to) ?? 1) - 1);
    }
    out.push(render(drafts.get(next)!));
  }
  return out;
}

/**
 * The category the merged column reports when the projects disagree.
 *
 * Majority, and a tie settled toward the LESS final category. Reading a column
 * as done when some project treats it as open would report that project's open
 * work as finished, which is the expensive direction to be wrong in.
 */
function categoryOf(rows: readonly ColumnInput[]): string {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
  return [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || rankOf(a[0]) - rankOf(b[0]) || a[0].localeCompare(b[0])
  )[0][0];
}

/** The spelling and colour most projects use, ties settled alphabetically. */
function commonest<T extends string>(values: readonly T[]): T {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

function render(draft: Draft): MergedColumn {
  return {
    id: draft.id,
    name: commonest(draft.rows.map((r) => r.name.trim())),
    category: categoryOf(draft.rows),
    color: commonest(draft.rows.map((r) => r.color)),
    projects: [...new Set(draft.rows.map((r) => r.project_key))].sort(),
  };
}
