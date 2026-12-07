import { isLevel, isRequestId, LEVELS, MAX_STRING, type LogLevel } from './log.ts';

/**
 * The reading half of the application log: what `GET /api/v1/logs` accepts, and
 * where one poll of it stops (SQ-485, part of SQ-483).
 *
 * `log.ts` next door decides what a record IS and `logger.ts` writes it. This
 * decides what a collector may ask for and, more importantly, how far it is
 * allowed to read. Pure and import-free beyond `log.ts`, which is itself pure,
 * for the same reason as the rest of that family: the route talks to Postgres,
 * so a plain node check script cannot load it, and the half worth checking is
 * the half with no database in it.
 *
 * THE CURSOR IS THE WHOLE PROBLEM, AND `db/022_app_logs.sql` SAID SO. Ids come
 * from a `bigserial`, which hands out numbers at insert time and not at commit
 * time. Two inserts overlapping means the higher id can be visible while the
 * lower one is still in flight. A puller that reads to `max(id)` and moves its
 * cursor there has not read that row and never will: the next poll asks for
 * `id > cursor` and the row is behind it. Nothing errors. Nothing looks wrong
 * in SquareUP. The only trace is a hole in a lake on another machine, and there
 * is nothing to compare it against to notice.
 *
 * SO A POLL STOPS SHORT, ON PURPOSE. The horizon is the highest id whose row
 * Postgres began writing longer ago than `settle_ms`, read off `wrote_at`
 * (db/023), which is the one column on the row that runs in the same order as
 * the id. Rows newer than that are not returned and the cursor does not pass
 * them, so an insert that was in flight during one poll is picked up by the
 * next one instead of being stepped over.
 *
 * WHAT THAT DOES NOT PROMISE. It is a window, not a proof. A single-row insert
 * that takes longer than the window can still commit behind a cursor that has
 * moved past it. Every log row is its own autocommit insert of one small tuple,
 * so the window is orders of magnitude wider than the thing it covers, but a
 * database stalled for two seconds mid-insert is a real state and this is the
 * honest description of what happens then: that row is not shipped. Anything
 * that has to be provable belongs in `squareup.events`, which is written inside
 * the transaction it records and is the audit trail. This is a log.
 *
 * A CALLER CAN TURN IT OFF. `settle_ms=0` reads to the newest row, which is
 * what a human debugging a request that just failed wants: they are watching,
 * not shipping, and the failure mode of a dropped row is that they refresh.
 */

/* ------------------------------------------------------------------ limits */

/** Same default and ceiling as the events tap, so the two taps page alike. */
export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;

/**
 * How long a row is left alone before a poll may read past it.
 *
 * Two seconds against a single-tuple autocommit insert is not a close call: the
 * write it covers is sub-millisecond, and the cost of the margin is that a
 * collector's records are two seconds behind, which no consumer of a log
 * notices. It is deliberately not smaller. Tuning this down to look responsive
 * would be trading the guarantee for a number nobody reads.
 */
export const DEFAULT_SETTLE_MS = 2_000;

/**
 * A ceiling on the window, because it also holds records BACK. A caller that
 * asked for an hour would be shipping an hour late and would have to wait an
 * hour to find out. A minute is past any plausible insert and still short
 * enough that the mistake is visible in one poll.
 */
export const MAX_SETTLE_MS = 60_000;

/* ------------------------------------------------------------------ levels */

/**
 * Every level at or above `min`, for the `level=` filter.
 *
 * A minimum rather than an exact match because that is the question anyone
 * actually has: `level=warn` means "show me what went wrong", not "warnings and
 * please hide the errors". `LEVELS` is ordered lowest first and the order is
 * load bearing there too.
 */
export function levelsAtLeast(min: LogLevel): LogLevel[] {
  return LEVELS.slice(LEVELS.indexOf(min));
}

/* ------------------------------------------------------------------- query */

export interface LogQuery {
  /** Exclusive: rows with an id above this. `0` is from the beginning. */
  since: number;
  limit: number;
  settleMs: number;
  /** Null when no level filter was asked for, which is every level. */
  levels: LogLevel[] | null;
  /** Exact `event` name. Null when unfiltered. */
  event: string | null;
  requestId: string | null;
}

export type ParsedLogQuery =
  | { ok: true; query: LogQuery }
  | { ok: false; field: string; expected: string };

/**
 * A whole number from a query string, or null if it is not one.
 *
 * `Number('abc')` is `NaN`, and `id > NaN` matches no rows at all, so a typo in
 * `since` reads as "the log is empty" and a collector built on that ships
 * nothing forever without a single error. Every numeric parameter here is
 * checked rather than coerced for that reason.
 */
function whole(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Read one poll's parameters, refusing what cannot be answered rather than
 * quietly answering something else.
 *
 * Out-of-range numbers are CLAMPED and unparseable ones are REFUSED, which
 * sounds inconsistent and is not: `limit=5000` is a caller asking for as much
 * as it can have, and giving it a thousand is that answer. `limit=lots` is a
 * caller that thinks it said something. The same split applies to `level` and
 * `request_id`: both are refused rather than ignored, because an ignored filter
 * returns MORE than was asked for, and a filter nothing can match returns
 * nothing forever with no way to tell that apart from a quiet system.
 */
export function parseLogQuery(params: URLSearchParams): ParsedLogQuery {
  const query: LogQuery = {
    since: 0,
    limit: DEFAULT_LIMIT,
    settleMs: DEFAULT_SETTLE_MS,
    levels: null,
    event: null,
    requestId: null,
  };

  const since = params.get('since');
  if (since !== null && since !== '') {
    const value = whole(since);
    if (value === null) return { ok: false, field: 'since', expected: 'a whole number, the id this poll carries on from' };
    query.since = value;
  }

  const limit = params.get('limit');
  if (limit !== null && limit !== '') {
    const value = whole(limit);
    if (value === null) return { ok: false, field: 'limit', expected: `a whole number, at most ${MAX_LIMIT}` };
    query.limit = clamp(value, 1, MAX_LIMIT);
  }

  const settle = params.get('settle_ms');
  if (settle !== null && settle !== '') {
    const value = whole(settle);
    if (value === null) return { ok: false, field: 'settle_ms', expected: `a whole number of milliseconds, at most ${MAX_SETTLE_MS}` };
    query.settleMs = clamp(value, 0, MAX_SETTLE_MS);
  }

  const level = params.get('level');
  if (level !== null && level !== '') {
    // `levelFrom` in log.ts falls back for an unrecognised value, which is right
    // for configuration and wrong here: a logger that refuses to start over
    // SQUAREUP_LOG_LEVEL takes the site down, whereas a filter that silently
    // widens hands back records the caller believed it had excluded.
    if (!isLevel(level)) return { ok: false, field: 'level', expected: `one of ${LEVELS.join(', ')}` };
    query.levels = levelsAtLeast(level);
  }

  const event = params.get('event');
  if (event !== null && event !== '') {
    if (event.length > MAX_STRING) return { ok: false, field: 'event', expected: `at most ${MAX_STRING} characters` };
    query.event = event;
  }

  const requestId = params.get('request_id');
  if (requestId !== null && requestId !== '') {
    // The same shape the writer would have accepted. An id outside it is not in
    // any row by construction, so refusing says "that is not an id" instead of
    // "no records", which are very different things to be told while looking
    // for a request somebody swears they made.
    if (!isRequestId(requestId)) return { ok: false, field: 'request_id', expected: 'a request id as issued, see the x-request-id header' };
    query.requestId = requestId;
  }

  return { ok: true, query };
}

/* ------------------------------------------------------------------ cursor */

export interface CursorInput {
  /** The cursor this poll came in with. */
  since: number;
  /** Highest id the settle window allowed this poll to consider. */
  horizon: number;
  /** Id of the last row returned, or null when none were. */
  lastId: number | null;
  count: number;
  limit: number;
}

/**
 * Where the caller's cursor should be after this poll.
 *
 * A short page means everything up to the horizon has been considered, so the
 * cursor goes to the HORIZON and not to the last row returned. That matters
 * only when a filter is on, and then it matters a lot: a collector watching
 * `level=error` on a healthy system would otherwise never advance, and every
 * poll would re-scan the whole table from the last error to the end, growing
 * more expensive the longer nothing goes wrong.
 *
 * A full page means the limit cut the batch off before the horizon, so the
 * cursor is the last row returned and the next poll picks up from there.
 *
 * It never moves backwards. A horizon lower than the cursor means rows were
 * deleted underneath the reader (the table comment says they are safe to delete
 * once shipped), and re-shipping what has already gone is worse than waiting.
 */
export function cursorFor({ since, horizon, lastId, count, limit }: CursorInput): number {
  if (count >= limit) return lastId ?? since;
  return Math.max(since, horizon);
}
