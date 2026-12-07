/**
 * The wire-shape validation for `GET /api/v1/issues` (SQ-803).
 *
 * Two failure modes here were silent, which is why they get their own module.
 * The first was a stray parameter name, ignored because `p.get('state')`
 * returns null when the caller meant `status`: `?state=banana` slipped past
 * as the empty filter and answered with the full page, and a count that read
 * from that number was off by a project the same day. The second was a value
 * outside the set the filter reads: `?status=in_progress` (a category, not a
 * name) matched no status row and returned the empty list, again silently,
 * again reading as "no matching tickets" when it was really "no such filter".
 *
 * The route stays thin. This module carries the lists a caller can send, so
 * `scripts/issue-filter-check.mjs` can pin them off the model and against the
 * database enums without spinning up a server.
 *
 * Dynamic status names live in the database, so their check needs a query and
 * stays in the route. Everything static (parameter names, enum values, order
 * keys) lives here.
 */
import { ISSUE_TYPES, PRIORITIES, STATUS_CATEGORIES } from './types.ts';

/** Every parameter GET /issues reads. Any other name is refused with 400 `unknown_param`. */
export const ISSUE_FILTER_PARAMS = [
  'project', 'type', 'status', 'status_category', 'priority',
  'assignee', 'team', 'sprint', 'org_sprint', 'epic', 'parent',
  'claimed', 'unblocked', 'backlog', 'q', 'order', 'dir', 'limit', 'offset',
] as const;

export type IssueFilterParam = typeof ISSUE_FILTER_PARAMS[number];

export const CLAIMED_VALUES = ['yes', 'no'] as const;
export const BOOLEAN_VALUES = ['true', 'false'] as const;
export const ORDER_VALUES = [
  'rank', 'created', 'updated', 'activity', 'priority', 'points', 'status', 'key',
] as const;

/**
 * Sort direction. Every order has a natural default (newest-first for dates,
 * highest-first for points) and `dir` overrides it, which is what a second click
 * on a column header sends. `rank` ignores it: rank IS the manual ordering, so
 * reversing it would present a hand-made backlog upside down and call it a sort.
 */
export const DIR_VALUES = ['asc', 'desc'] as const;

const KNOWN_PARAMS: ReadonlySet<string> = new Set(ISSUE_FILTER_PARAMS);

/**
 * The first parameter name in `sent` GET /issues does not read, or null.
 *
 * Returns the first only (not every unknown), because the client fixes them
 * one at a time: naming all of them at once buries the one they actually care
 * about, and the caller has the list to compare against in `allowed`.
 */
export function firstUnknownParam(sent: Iterable<string>): string | null {
  for (const k of sent) if (!KNOWN_PARAMS.has(k)) return k;
  return null;
}

/** The refusal message for an unknown parameter. Names the allowed set alphabetically. */
export function unknownParamMessage(name: string): string {
  const allowed = [...ISSUE_FILTER_PARAMS].sort().join(', ');
  return `\`${name}\` is not a filter on GET /issues. Nothing was returned. Allowed: ${allowed}.`;
}

/** The refusal message for a `status` value that names no status in scope. */
export function unknownStatusMessage(name: string): string {
  return `No status named ${JSON.stringify(name)} on any project you can see. ` +
    '`status` takes the status NAME (case-insensitive), not the category. ' +
    'For "everything not done", use `status_category=todo,in_progress`. Nothing was returned.';
}

/**
 * The static enum sets that pin the value axes on this route. Kept as a table
 * so `issue-filter-check.mjs` can assert the shape without repeating the list.
 * `status` is not here because its allowed values are the rows of a database
 * table, not a literal.
 */
export const ISSUE_FILTER_ENUMS: ReadonlyArray<{
  field: IssueFilterParam;
  allowed: readonly string[];
  /** `true` when the parameter is a comma-separated list, `false` when it is a single value. */
  list: boolean;
}> = [
  { field: 'type', allowed: ISSUE_TYPES, list: true },
  { field: 'status_category', allowed: STATUS_CATEGORIES, list: true },
  { field: 'priority', allowed: PRIORITIES, list: true },
  { field: 'claimed', allowed: CLAIMED_VALUES, list: false },
  { field: 'unblocked', allowed: BOOLEAN_VALUES, list: false },
  { field: 'backlog', allowed: BOOLEAN_VALUES, list: false },
  { field: 'order', allowed: ORDER_VALUES, list: false },
  { field: 'dir', allowed: DIR_VALUES, list: false },
];

