/**
 * The column registry for the issues list (SQ-867).
 *
 * One place that knows what a column is called, how wide it is, whether it can
 * be sorted, and whether it shows by default. The header row and the row body
 * both read it, so a column cannot exist in one and not the other, which is the
 * failure that made the previous fixed layout awkward to change.
 *
 * `width` and `hide` are the Tailwind classes the row already used. They live
 * here rather than in the row so the header can line up with the body without
 * either side hardcoding the other's measurements.
 */
export interface IssueColumn {
  id: string;
  label: string;
  /** The `order` value this column sorts by, or null when it is not sortable. */
  order: string | null;
  /** Shown when the viewer has never chosen. */
  byDefault: boolean;
  /** Fixed width class, or null for the flexible one. */
  width: string | null;
  /** Responsive visibility class the row already applied. */
  hide: string;
  /** Right-aligned columns (numbers and times) so digits line up. */
  numeric?: boolean;
  /** A column the viewer cannot turn off, because the row stops making sense. */
  locked?: boolean;
}

export const ISSUE_COLUMNS: IssueColumn[] = [
  { id: 'type',     label: '',         order: null,       byDefault: true,  width: 'w-[18px]',  hide: '', locked: true },
  { id: 'key',      label: 'Key',      order: 'key',      byDefault: true,  width: 'w-[86px]',  hide: '', locked: true },
  { id: 'title',    label: 'Title',    order: null,       byDefault: true,  width: null,        hide: '', locked: true },
  { id: 'labels',   label: 'Labels',   order: null,       byDefault: false, width: 'w-[150px]', hide: 'hidden xl:flex' },
  { id: 'claim',    label: 'Held by',  order: null,       byDefault: true,  width: 'w-[120px]', hide: 'hidden md:flex' },
  { id: 'project',  label: 'Project',  order: null,       byDefault: true,  width: 'w-[62px]',  hide: 'hidden sm:flex' },
  { id: 'points',   label: 'Pts',      order: 'points',   byDefault: true,  width: 'w-[34px]',  hide: 'hidden sm:flex', numeric: true },
  { id: 'priority', label: 'Pri',      order: 'priority', byDefault: true,  width: 'w-[18px]',  hide: '' },
  { id: 'status',   label: 'Status',   order: 'status',   byDefault: true,  width: 'w-[96px]',  hide: 'hidden sm:flex' },
  { id: 'assignee', label: 'Owner',    order: null,       byDefault: true,  width: 'w-[26px]',  hide: '' },
  { id: 'activity', label: 'Activity', order: 'activity', byDefault: true,  width: 'w-[62px]',  hide: 'hidden lg:flex', numeric: true },
  { id: 'updated',  label: 'Updated',  order: 'updated',  byDefault: false, width: 'w-[62px]',  hide: 'hidden lg:flex', numeric: true },
  { id: 'created',  label: 'Created',  order: 'created',  byDefault: false, width: 'w-[62px]',  hide: 'hidden lg:flex', numeric: true },
];

export const COLUMN_COOKIE = 'sq_issue_cols';

const BY_ID = new Map(ISSUE_COLUMNS.map((c) => [c.id, c]));

/**
 * Which columns to render, from the cookie value.
 *
 * An unreadable or absent cookie gives the defaults rather than an empty row.
 * An unknown id in the cookie is DROPPED rather than refused: the cookie
 * outlives deploys, so a column removed in a release would otherwise leave
 * every viewer who had selected it staring at a broken list until they cleared
 * their browser state.
 *
 * Locked columns are always included whatever the cookie says. A row with no
 * key and no title is not a narrower view, it is an empty one.
 */
export function visibleColumns(cookie: string | undefined): IssueColumn[] {
  const locked = ISSUE_COLUMNS.filter((c) => c.locked);
  if (!cookie) return ISSUE_COLUMNS.filter((c) => c.byDefault || c.locked);
  const wanted = new Set(
    cookie.split(',').map((s) => s.trim()).filter((s) => BY_ID.has(s))
  );
  if (!wanted.size) return ISSUE_COLUMNS.filter((c) => c.byDefault || c.locked);
  for (const c of locked) wanted.add(c.id);
  return ISSUE_COLUMNS.filter((c) => wanted.has(c.id));
}

/** The cookie value for a chosen set. Locked columns are implied, not stored. */
export function serializeColumns(ids: Iterable<string>): string {
  const want = new Set(ids);
  return ISSUE_COLUMNS.filter((c) => want.has(c.id) && !c.locked).map((c) => c.id).join(',');
}

/**
 * The direction a fresh click on `order` should ask for.
 *
 * Clicking the column you are already sorting by reverses it. Clicking a new
 * one starts at that column's natural direction rather than inheriting the
 * previous column's, because inheriting produces "sort by points, ascending"
 * on a first click, which nobody means.
 */
export function nextDir(column: string, currentOrder: string, currentDir: string): 'asc' | 'desc' {
  if (column !== currentOrder) return column === 'key' ? 'asc' : 'desc';
  return currentDir === 'desc' ? 'asc' : 'desc';
}
