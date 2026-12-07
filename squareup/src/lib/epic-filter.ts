/**
 * The /epics filter bar (SQ-1337, #304). Matt, 2026-09-21: "/epics should show
 * filter panels so hide completed or show in progress etc sorting".
 *
 * URL-driven so a view is linkable and survives a reload, the same way
 * /perspective and /my-work work: `?status=open&project=CAVER&sort=progress`.
 * The rows come from `epicRows()` unchanged (a few hundred at most), so the
 * filter and the sort are pure functions over them, and a plain node check
 * can pin every branch without the database layer.
 */

export const EPIC_STATUS = ['all', 'open', 'in_progress', 'done'] as const;
export type EpicStatusFilter = (typeof EPIC_STATUS)[number];

export const EPIC_SORT = ['default', 'progress', 'points', 'due'] as const;
export type EpicSort = (typeof EPIC_SORT)[number];

export interface EpicFilter { status: EpicStatusFilter; project: string | null; sort: EpicSort }

/** The little a row needs to be filtered and sorted. `EpicRow` satisfies it. */
export interface FilterableEpic {
  key: string;
  project_key: string;
  status_category: string;
  total: number;
  done: number;
  points: string | number | null;
  due_date: string | null;
}

/** Unknown values fall back to the default rather than 400ing a page view. */
export function parseEpicFilter(sp: { status?: string; project?: string; sort?: string } | undefined): EpicFilter {
  const status = (EPIC_STATUS as readonly string[]).includes(sp?.status ?? '') ? (sp!.status as EpicStatusFilter) : 'all';
  const sort = (EPIC_SORT as readonly string[]).includes(sp?.sort ?? '') ? (sp!.sort as EpicSort) : 'default';
  const project = (sp?.project ?? '').trim().toUpperCase() || null;
  return { status, project, sort };
}

export function matchesEpicFilter(e: FilterableEpic, f: EpicFilter): boolean {
  if (f.project && e.project_key.toUpperCase() !== f.project) return false;
  switch (f.status) {
    case 'open': return e.status_category !== 'done';
    case 'in_progress': return e.status_category === 'in_progress';
    case 'done': return e.status_category === 'done';
    default: return true;
  }
}

export function progressOf(e: FilterableEpic): number {
  return e.total ? e.done / e.total : 0;
}

/** node-postgres delivers numeric as a string (SQ-1339), so points are coerced here. */
export function pointsOf(e: FilterableEpic): number {
  return Number(e.points ?? 0) || 0;
}

/**
 * `default` keeps the query's own order (category, project, newest first),
 * which is why it is a stable no-op here. The others are what a reader asks
 * for when they open the page: least finished first, biggest first, soonest
 * due first with undated epics last.
 */
export function sortEpics<T extends FilterableEpic>(rows: readonly T[], sort: EpicSort): T[] {
  const out = rows.slice();
  if (sort === 'progress') out.sort((a, b) => progressOf(a) - progressOf(b) || b.total - a.total);
  if (sort === 'points') out.sort((a, b) => pointsOf(b) - pointsOf(a));
  if (sort === 'due') out.sort((a, b) => {
    if (!a.due_date && !b.due_date) return 0;
    if (!a.due_date) return 1;
    if (!b.due_date) return -1;
    return a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : 0;
  });
  return out;
}

export function applyEpicFilter<T extends FilterableEpic>(rows: readonly T[], f: EpicFilter): T[] {
  return sortEpics(rows.filter((e) => matchesEpicFilter(e, f)), f.sort);
}

/** An epic with no children was described in prose and never cut, or cut and never linked (CAVER-742). */
export function hasNoChildren(e: FilterableEpic): boolean {
  return e.total === 0;
}

/** The query string for a control, keeping the other two parameters. Defaults are omitted so the plain URL stays plain. */
export function epicQuery(f: EpicFilter, patch: Partial<EpicFilter>): string {
  const n = { ...f, ...patch };
  const parts: string[] = [];
  if (n.status !== 'all') parts.push(`status=${n.status}`);
  if (n.project) parts.push(`project=${encodeURIComponent(n.project)}`);
  if (n.sort !== 'default') parts.push(`sort=${n.sort}`);
  return parts.length ? `/epics?${parts.join('&')}` : '/epics';
}
