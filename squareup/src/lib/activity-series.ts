/**
 * Issue activity, read back out of the event stream (#252).
 *
 * Pure, and in its own file with no imports, for the same reason burndown.ts
 * and sprint-analytics.ts are: the half worth testing has to load in a plain
 * node check script that cannot reach the database. See burndown.ts for the
 * fuller argument against a snapshot table; the short version is that
 * `squareup.events` already holds every transition, so a daily activity count
 * is a question asked of history, not a second copy of it a job has to keep
 * current.
 *
 * WHY OPENED, CLOSED AND REOPENED ARE SEPARATE FROM MOVES. "8 transitions
 * today" says nothing about whether the board is clearing or filling. Opened,
 * closed and reopened are the three transitions that change whether an issue
 * is DONE, so they get their own counters and a net line. Every other
 * transition, sideways between todo/in_progress/waiting, is a "move" bucketed
 * by where it landed: still useful (a pile of moves into `waiting` with no
 * matching close is a gate backing up) but not the headline.
 *
 * WHY CATEGORY COMES FROM A CALLBACK, NOT A FIXED MAP. `squareup.statuses`
 * only constrains `category` to todo/in_progress/done at the database layer
 * (db/001_init.sql); `waiting` is a naming convention layered on top of
 * `in_progress` by gate-stage.ts's `Waiting: *` names, and different projects
 * can and do have different status names for the same category. Baking a
 * status-name list in here would drift from the statuses table the moment a
 * project renamed one. The caller (src/lib/activity.ts) builds `categoryOf`
 * from `select name, category from squareup.statuses`, layering the waiting
 * convention on top; this module only ever sees the result.
 *
 * WHY UNKNOWN STATUSES ARE IGNORED, NOT ERRORED. A status renamed or deleted
 * after the event was recorded still leaves the event in the stream. `to`
 * resolving to no known status must not throw or silently mis-bucket the
 * count into `done`; it is dropped from `moves` and cannot close or reopen
 * anything, because neither answer is one this module can stand behind.
 */

/** One event this module reads. A trimmed `squareup.events` row. */
export interface ActivityEvent {
  kind: string;
  field?: string | null;
  from?: string | null;
  to?: string | null;
  at: string; // ISO timestamp
}

/** The four buckets a status category collapses to, plus the escape hatch. */
export type StatusCategory = 'todo' | 'in_progress' | 'waiting' | 'done' | 'unknown';

/** Maps a status NAME (as recorded on the event) to its category. */
export type StatusCategoryOf = (name: string) => StatusCategory;

export interface MoveCounts {
  todo: number;
  in_progress: number;
  waiting: number;
  done: number;
}

export interface ActivityDay {
  /** UTC calendar day, `YYYY-MM-DD`. */
  date: string;
  opened: number;
  closed: number;
  reopened: number;
  moves: MoveCounts;
}

export interface ActivityTotals {
  opened: number;
  closed: number;
  reopened: number;
  moves: MoveCounts;
}

export interface ActivitySeries {
  days: ActivityDay[];
  totals: ActivityTotals;
  /** Cumulative opened-minus-closed, one entry per day, same order as `days`. */
  net: number[];
}

export interface BuildActivitySeriesOptions {
  /** How many days the window covers, the last one ending on `now`'s UTC day. */
  days: number;
  /** ISO timestamp for "today". Defaults to the real clock; a check script pins it. */
  now?: string;
  categoryOf: StatusCategoryOf;
}

const DAY_MS = 86_400_000;

/** The UTC calendar day an ISO timestamp falls in, `YYYY-MM-DD`. */
const dayKey = (at: string): string => new Date(at).toISOString().slice(0, 10);

/** Midnight UTC of the day an ISO timestamp falls in, as epoch millis. */
const dayStart = (at: string): number => Date.parse(`${dayKey(at)}T00:00:00.000Z`);

const emptyMoves = (): MoveCounts => ({ todo: 0, in_progress: 0, waiting: 0, done: 0 });

const emptyDay = (date: string): ActivityDay => ({ date, opened: 0, closed: 0, reopened: 0, moves: emptyMoves() });

/** Kinds that mean "this issue was filed". `issue.opened` covers a possible
 *  future rename; every caller in model.ts today writes `issue.created`. */
const OPENED_KINDS = new Set(['issue.created', 'issue.opened']);

/**
 * Zero-filled daily activity for the last `days` UTC days ending on `now`
 * (inclusive), reconstructed from raw events.
 *
 * Events outside the window are read but not bucketed: a transition dated
 * before the window still needed evaluating to decide `from`'s category, but
 * this function is only ever handed already-filtered rows (see activity.ts),
 * so in practice everything passed in lands in the window or is dropped
 * silently here as a defensive backstop.
 */
export function buildActivitySeries(
  events: readonly ActivityEvent[],
  options: BuildActivitySeriesOptions
): ActivitySeries {
  const { days, categoryOf } = options;
  const nowMs = options.now ? Date.parse(options.now) : Date.now();
  const todayStart = dayStart(new Date(nowMs).toISOString());
  const windowStart = todayStart - (days - 1) * DAY_MS;

  // A stable day axis, zero-filled, so a quiet window still renders every bar.
  const byDate = new Map<string, ActivityDay>();
  const order: string[] = [];
  for (let i = 0; i < days; i++) {
    const t = windowStart + i * DAY_MS;
    const key = new Date(t).toISOString().slice(0, 10);
    byDate.set(key, emptyDay(key));
    order.push(key);
  }

  for (const e of events) {
    const t = Date.parse(e.at);
    if (!Number.isFinite(t) || t < windowStart || t >= todayStart + DAY_MS) continue;
    const bucket = byDate.get(dayKey(e.at));
    if (!bucket) continue; // defensive: should be unreachable given the bound above

    if (OPENED_KINDS.has(e.kind)) {
      bucket.opened++;
      continue;
    }

    if (e.kind !== 'issue.transitioned' || e.field !== 'status' || !e.to) continue;
    const toCat = categoryOf(e.to);
    const fromCat = e.from ? categoryOf(e.from) : null;

    if (toCat !== 'unknown') bucket.moves[toCat]++;

    if (toCat === 'done' && fromCat !== 'done') {
      // `from` unrecorded (the webhook close path) reads as not-done, per the
      // same convention burndown.ts uses: a missing origin must not read as
      // "already done" and erase the step down the event represents.
      bucket.closed++;
    } else if (fromCat === 'done' && toCat !== 'done') {
      bucket.reopened++;
    }
  }

  const days_ = order.map((k) => byDate.get(k)!);

  const totals: ActivityTotals = days_.reduce(
    (acc, d) => {
      acc.opened += d.opened;
      acc.closed += d.closed;
      acc.reopened += d.reopened;
      acc.moves.todo += d.moves.todo;
      acc.moves.in_progress += d.moves.in_progress;
      acc.moves.waiting += d.moves.waiting;
      acc.moves.done += d.moves.done;
      return acc;
    },
    { opened: 0, closed: 0, reopened: 0, moves: emptyMoves() }
  );

  let running = 0;
  const net = days_.map((d) => (running += d.opened - d.closed));

  return { days: days_, totals, net };
}
