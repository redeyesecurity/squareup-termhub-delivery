/**
 * The zone a project's dates resolve in, and the one place a zone name is
 * allowed in from outside (#195, SQ-1422).
 *
 * WHY A VALIDATOR AT ALL. The burndown window resolves the sprint boundary with
 * `AT TIME ZONE $n`, and Postgres RAISES on a name it does not recognise. So an
 * unvalidated zone on a project is not a cosmetic problem: it is a 500 on the
 * sprint page, delayed until somebody opens the chart, long after the save that
 * caused it looked fine.
 *
 * WHY THE LIST RATHER THAN A try/catch. `new Intl.DateTimeFormat(l, { timeZone })`
 * throws only on names ICU cannot parse at all, and it is case-insensitive and
 * alias-tolerant: it accepts `america/chicago` and `utc`, both of which this
 * database refuses. Checking against the canonical list instead means the value
 * that reaches SQL is one Postgres certainly knows. Measured on node 22 and
 * postgres 16: `Intl.supportedValuesOf('timeZone')` is 418 names and every one
 * of them is in `pg_timezone_names` (598), so the list is a strict subset and
 * acceptance here implies acceptance there.
 *
 * UTC IS NOT IN THAT LIST. `supportedValuesOf` returns region zones only, no
 * `UTC`, no `Etc/*`, no `GMT`. It is the default on every project, so it is
 * added explicitly rather than discovered missing by the first project that
 * never set a zone.
 */

/** What a project resolves its dates in until somebody says otherwise. */
export const PROJECT_TIMEZONE_DEFAULT = 'UTC';

/**
 * Every zone a project may be set to, sorted, with the default first.
 *
 * Built once per process. `supportedValuesOf` walks ICU's zone table, which is
 * not free, and this is read on every settings render.
 */
export const PROJECT_TIMEZONES: readonly string[] = [
  PROJECT_TIMEZONE_DEFAULT,
  ...(typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []),
];

const ALLOWED = new Set(PROJECT_TIMEZONES);

/** Whether `tz` is a zone this database will accept inside `AT TIME ZONE`. */
export function isProjectTimezone(tz: unknown): tz is string {
  return typeof tz === 'string' && ALLOWED.has(tz);
}

/**
 * `tz` if it is usable, the default otherwise.
 *
 * For READ paths only, where falling back is better than throwing: a row that
 * somehow holds a bad zone should still render its sprint, in UTC, the way it
 * did before this column existed. Write paths refuse instead, so a bad value
 * cannot get stored in the first place.
 */
export function projectTimezoneOr(tz: unknown, fallback = PROJECT_TIMEZONE_DEFAULT): string {
  return isProjectTimezone(tz) ? tz : fallback;
}
