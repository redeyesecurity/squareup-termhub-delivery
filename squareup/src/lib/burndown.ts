/**
 * A sprint burndown, reconstructed from the event stream (SQ-11).
 *
 * Pure on purpose, and in its own file rather than beside the query in
 * model.ts, because model.ts imports the database layer and so cannot be loaded
 * by a plain node check script. Same split as sprint-retro.ts,
 * sprint-progress.ts and sprint-selection.ts: the half worth testing has no
 * imports at all.
 *
 * WHY THERE IS NO BURNDOWN TABLE. Every transition is already a row in
 * `squareup.events`, and so is every move between sprints. A burndown is
 * therefore a question asked of history, not a second copy of it kept up to
 * date by a nightly job. A snapshot table would be one more thing to backfill,
 * one more thing to get out of step with the board, and it would still be
 * unable to answer "what did this look like at 11am" for any day before it was
 * switched on. Reading the stream can.
 *
 * WHY IT IS RECONSTRUCTED BACKWARDS. An event records what a field moved FROM
 * and what it moved TO, so the value at any instant is the `from` of the first
 * change after that instant, and the value now when there are no changes left.
 * Walking forwards instead would need the value the issue was created with,
 * which nothing records. Walking backwards from the present needs only what is
 * already there.
 *
 * WHAT THIS DELIBERATELY CANNOT DO. Estimates are not evented: `story_points`
 * is written straight onto the issue with no `from` and no `to`. Every point in
 * the series therefore weighs a ticket at the estimate it carries NOW, so
 * re-pointing a ticket mid-sprint rewrites its whole history rather than
 * showing a step. That is stated here and in the API rather than papered over,
 * because a burndown that quietly disagrees with the board is worse than one
 * that says which parts of it are exact.
 *
 * WHY THE IDEAL LINE DOES NOT FOLLOW SCOPE. It runs from the scope at the
 * opening instant down to zero at the sprint end, and stays there when work is
 * added. An ideal line rebased on every scope change is a line the sprint is
 * always on, which is the same as having no line. Scope arriving late shows up
 * as the actual line moving away from a fixed reference, which is the thing a
 * timeline-critical bid needs to see.
 */

/** What the vertical axis counts. Points when the sprint has any, issues otherwise. */
export type BurndownMeasure = 'points' | 'issues';

/** The two states a burndown cares about. Everything not done is remaining. */
export type BurndownState = 'open' | 'done';

/** One recorded change: when it happened, and the value it moved away from. */
export interface BurndownChange<T> {
  at: string;
  /**
   * The value before the change. Null means the event did not record one, which
   * the GitHub webhook's close path does.
   */
  from: T | null;
}

/**
 * One issue's history, as far as the event stream can tell it.
 *
 * Both change lists are ascending by time and cover the issue's whole life, not
 * just the sprint window: a change made after the sprint closed is what says
 * where the issue stood while it was open.
 */
export interface BurndownIssueInput {
  key: string;
  title: string;
  /** Story points now, or null when the ticket was never estimated. */
  points: number | null;
  /** An issue is in no sprint before it exists. */
  createdAt: string;
  /** The sprint it sits in now, null for the backlog. */
  sprintNow: string | null;
  /** Its status category now, collapsed to the two states that matter. */
  stateNow: BurndownState;
  /** `issue.sprint_changed` events, ascending. `from` is a sprint id or null. */
  sprintChanges: readonly BurndownChange<string>[];
  /** `issue.transitioned` events on status, ascending. */
  statusChanges: readonly BurndownChange<BurndownState>[];
}

/** The window a burndown is drawn over. */
export interface BurndownWindow {
  /** The sprint being reconstructed. Membership is tested against this id. */
  sprintId: string;
  /** When the sprint started. The left edge and the ideal line's origin. */
  startedAt: string;
  /** When it is due to end. The right edge and where the ideal line reaches zero. */
  endsAt: string;
  /** Now for a running sprint, the completion time for a finished one. */
  asOf: string;
  /**
   * The IANA zone the three instants above were resolved in (#195, SQ-1422).
   *
   * Carried rather than inferred because it is not recoverable from the
   * instants: `2026-09-10 05:00Z` is midnight in Chicago and 5 AM in London,
   * and only the producer knows which was meant. The chart reads it so the
   * axis stamps a deadline at the midnight the team agreed to rather than at
   * whatever hour the renderer's own zone makes of it.
   */
  timezone: string;
}

export interface BurndownPoint {
  at: string;
  /**
   * The straight reference line, opening scope to zero at the end. Present for
   * every point, including ones in the future: that is what it is for.
   */
  ideal: number;
  /** Everything in the sprint at that instant. Null after `asOf`. */
  scope: number | null;
  /** Everything in the sprint and not finished. The burndown line. Null after `asOf`. */
  remaining: number | null;
  /** Finished by that instant, so `scope` less `remaining`. Null after `asOf`. */
  completed: number | null;
}

/** Work arriving in or leaving the sprint after it started. */
export interface BurndownScopeChange {
  at: string;
  key: string;
  title: string;
  direction: 'in' | 'out';
  /** How much the scope moved, in the series' measure. Always positive. */
  amount: number;
}

/**
 * Where the sprint lands if it carries on the way it has been going.
 *
 * `at_risk` is the answer the ticket exists for. Gov bid work is timeline
 * critical, and "we are 60 percent through the sprint and 30 percent through
 * the work" is a fact the board already holds and nothing was saying out loud.
 */
export type BurndownVerdict =
  | 'empty'
  | 'too_early'
  | 'stalled'
  | 'on_track'
  | 'at_risk'
  | 'finished';

export interface BurndownForecast {
  verdict: BurndownVerdict;
  /** Units burnt per hour so far. Null when there is nothing to divide. */
  rate: number | null;
  /** When the remaining work reaches zero at that rate. Null when it never does. */
  finishAt: string | null;
  /** Hours between that finish and the sprint end. Negative is early. */
  slipHours: number | null;
  /** One line a person can read, and the same line the API returns. */
  detail: string;
}

export interface Burndown {
  measure: BurndownMeasure;
  startedAt: string;
  endsAt: string;
  asOf: string;
  /** The zone the instants resolve in, straight off the window (#195). */
  timezone: string;
  /** Scope at the opening instant: what the ideal line runs down from. */
  opening: number;
  /** Scope, remaining and completed as at `asOf`. */
  scope: number;
  remaining: number;
  completed: number;
  points: BurndownPoint[];
  /** Newest last, so it reads along the same axis as the chart. */
  scopeChanges: BurndownScopeChange[];
  forecast: BurndownForecast;
}

const HOUR = 3600_000;

/**
 * How many plotted points a burndown is worth.
 *
 * A one-day sprint sampled daily is two points and a straight line, which says
 * nothing; sampled every minute it is 1440 points nobody can read and a
 * response nobody wants to ship. The step is chosen from the window so both
 * ends behave: the smallest candidate that keeps the series under this.
 */
const MAX_POINTS = 48;

/** Sampling steps, in milliseconds, smallest first. */
const STEPS = [
  15 * 60_000, 30 * 60_000, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR,
  24 * HOUR, 2 * 24 * HOUR, 7 * 24 * HOUR,
];

/**
 * How much of the sprint has to have run before a rate means anything.
 *
 * One ticket closed in the first ten minutes of a day-long sprint implies a
 * rate of six a hour and a finish before lunch. Every early forecast is that
 * shape, and a forecast that swings wildly for the first hour is one nobody
 * trusts by the afternoon. Below this the verdict is `too_early` and no finish
 * time is offered at all.
 */
export const WARMUP_FRACTION = 0.1;

/** ...with a floor, so a fortnight-long sprint does not stay silent for a day and a half. */
export const WARMUP_MAX_HOURS = 4;

/** Slip under this reads as noise rather than as a late sprint. */
export const SLIP_TOLERANCE_HOURS = 1;

const ms = (iso: string): number => Date.parse(iso);
const iso = (t: number): string => new Date(t).toISOString();

/** Points, treating an unestimated ticket as zero rather than as an error. */
const weightOf = (i: BurndownIssueInput, measure: BurndownMeasure): number => {
  if (measure === 'issues') return 1;
  return typeof i.points === 'number' && Number.isFinite(i.points) ? i.points : 0;
};

/** Rounded to one place, because 3.0000000000000004 remaining is not a number. */
const tidy = (n: number): number => Math.round(n * 10) / 10;

/**
 * The value of a field at an instant: the `from` of the first change after it,
 * falling back to the value now.
 *
 * `unrecorded` is what an event with no `from` resolves to. For status that is
 * `open`, deliberately: the webhook that closes a ticket on a merged pull
 * request records only the destination, and reading the missing origin as
 * "already done" would erase the very step down that the event represents.
 */
function valueAt<T>(changes: readonly BurndownChange<T>[], at: number, now: T, unrecorded: T | null): T | null {
  for (const c of changes) {
    if (ms(c.at) > at) return c.from === null ? unrecorded : c.from;
  }
  return now;
}

/** Whether the issue was in this sprint at that instant. */
function inSprintAt(issue: BurndownIssueInput, window: BurndownWindow, at: number): boolean {
  // Nothing is in a sprint before it exists. Without this, an issue filed
  // mid-sprint and never moved reads as having been there from the start,
  // because it has no `sprint_changed` event to say otherwise.
  if (at < ms(issue.createdAt)) return false;
  return valueAt(issue.sprintChanges, at, issue.sprintNow, null) === window.sprintId;
}

/** Whether the issue was finished at that instant. */
function doneAt(issue: BurndownIssueInput, at: number): boolean {
  return valueAt(issue.statusChanges, at, issue.stateNow, 'open') === 'done';
}

/**
 * Points when the sprint has any estimates at all, issues otherwise.
 *
 * The same rule as the headline sprint percentage in sprint-progress.ts, and
 * for the same reason: a partly estimated sprint still reads in points, because
 * switching to a head count there silently throws away the estimates that do
 * exist. The caller is always told which one it got.
 */
export function burndownMeasure(issues: readonly BurndownIssueInput[]): BurndownMeasure {
  const total = issues.reduce((n, i) => n + (typeof i.points === 'number' && Number.isFinite(i.points) ? i.points : 0), 0);
  return total > 0 ? 'points' : 'issues';
}

/** The sampling instants: every step across the window, with both edges and `asOf` exact. */
function sampleTimes(startedAt: number, endsAt: number, asOf: number): number[] {
  const span = Math.max(endsAt, asOf) - startedAt;
  const step = STEPS.find((s) => span / s <= MAX_POINTS) ?? STEPS[STEPS.length - 1];
  const times = new Set<number>([startedAt]);
  for (let t = startedAt + step; t < Math.max(endsAt, asOf); t += step) times.add(t);
  // The last real reading is the one a person acts on, so it is the exact
  // instant rather than whichever bucket boundary happens to precede it.
  times.add(asOf);
  times.add(endsAt);
  return [...times].sort((a, b) => a - b);
}

/**
 * Reconstruct one sprint's burndown from its issues' histories.
 *
 * Every issue that was EVER in this sprint has to be passed in, not just the
 * ones sitting in it now. Completing a sprint reparents its unfinished work, so
 * a burndown built from current membership alone shows every finished sprint
 * burning cleanly to zero, which is the same flattering lie the retro snapshot
 * exists to avoid.
 */
export function buildBurndown(issues: readonly BurndownIssueInput[], window: BurndownWindow): Burndown {
  const measure = burndownMeasure(issues);
  const startedAt = ms(window.startedAt);
  // A sprint with no end date, or one whose dates were entered backwards, still
  // has to render. The last thing that happened is the right-hand edge then.
  const endsAt = ms(window.endsAt) > startedAt ? ms(window.endsAt) : Math.max(ms(window.asOf), startedAt + HOUR);
  // Deliberately NOT clamped to `endsAt`. A sprint still running past its due
  // date is the case the forecast exists for, and cutting the series off at the
  // end date would hide exactly that overrun.
  const asOf = Math.max(ms(window.asOf), startedAt);

  const at = (t: number) => {
    let scope = 0;
    let remaining = 0;
    for (const i of issues) {
      if (!inSprintAt(i, window, t)) continue;
      const w = weightOf(i, measure);
      scope += w;
      if (!doneAt(i, t)) remaining += w;
    }
    return { scope: tidy(scope), remaining: tidy(remaining) };
  };

  const opening = at(startedAt).scope;
  const nowState = at(asOf);

  const points: BurndownPoint[] = sampleTimes(startedAt, endsAt, asOf).map((t) => {
    // Clamped at both ends so a sprint running past its end date keeps a floor
    // of zero rather than an ideal line heading negative.
    const through = endsAt > startedAt ? (t - startedAt) / (endsAt - startedAt) : 1;
    const ideal = tidy(opening * Math.min(1, Math.max(0, 1 - through)));
    if (t > asOf) return { at: iso(t), ideal, scope: null, remaining: null, completed: null };
    const s = at(t);
    return { at: iso(t), ideal, scope: s.scope, remaining: s.remaining, completed: tidy(s.scope - s.remaining) };
  });

  return {
    measure,
    startedAt: iso(startedAt),
    endsAt: iso(endsAt),
    asOf: iso(asOf),
    timezone: window.timezone,
    opening,
    scope: nowState.scope,
    remaining: nowState.remaining,
    completed: tidy(nowState.scope - nowState.remaining),
    points,
    scopeChanges: scopeChanges(issues, { ...window, startedAt: iso(startedAt), asOf: iso(asOf) }, measure),
    forecast: forecast({
      opening,
      scope: nowState.scope,
      remaining: nowState.remaining,
      startedAt,
      endsAt,
      asOf,
      measure,
    }),
  };
}

/**
 * When work crossed the sprint boundary after it started.
 *
 * Kept as annotations rather than as a second line on the chart. Two series of
 * similar colour is the mistake that makes a burndown unreadable for a
 * colour-blind reader, and the scope line carries one fact per change while
 * costing a whole encoding. A marker on the instant, labelled with the ticket
 * that moved, says the same thing and says which ticket.
 */
function scopeChanges(
  issues: readonly BurndownIssueInput[],
  window: BurndownWindow,
  measure: BurndownMeasure
): BurndownScopeChange[] {
  const startedAt = ms(window.startedAt);
  const asOf = ms(window.asOf);
  const out: BurndownScopeChange[] = [];

  for (const issue of issues) {
    const amount = tidy(weightOf(issue, measure));
    // An issue filed straight into the sprint after it started has no
    // `sprint_changed` event to read: its arrival is its creation.
    const born = ms(issue.createdAt);
    if (born > startedAt && born <= asOf && inSprintAt(issue, window, born)) {
      out.push({ at: iso(born), key: issue.key, title: issue.title, direction: 'in', amount });
    }
    for (const change of issue.sprintChanges) {
      const t = ms(change.at);
      if (t <= startedAt || t > asOf) continue;
      const before = change.from === window.sprintId;
      const after = inSprintAt(issue, window, t);
      if (before === after) continue;
      out.push({ at: iso(t), key: issue.key, title: issue.title, direction: after ? 'in' : 'out', amount });
    }
  }

  return out.sort((a, b) => ms(a.at) - ms(b.at) || a.key.localeCompare(b.key));
}

const plural = (n: number, one: string) => `${tidy(n)} ${one}${tidy(n) === 1 ? '' : 's'}`;

/** Hours, to one place, because "3.0000001 hours late" is not a useful sentence. */
const hours = (n: number) => tidy(n);

function forecast(s: {
  opening: number;
  scope: number;
  remaining: number;
  startedAt: number;
  endsAt: number;
  asOf: number;
  measure: BurndownMeasure;
}): BurndownForecast {
  const unit = s.measure === 'points' ? 'point' : 'item';
  const none = { rate: null, finishAt: null, slipHours: null };

  if (s.scope <= 0) {
    return { verdict: 'empty', ...none, detail: 'The sprint holds nothing, so there is nothing to burn down.' };
  }
  if (s.remaining <= 0) {
    return { verdict: 'finished', ...none, detail: `Everything in the sprint is done: ${plural(s.scope, unit)} closed.` };
  }

  const elapsed = (s.asOf - s.startedAt) / HOUR;
  const window = (s.endsAt - s.startedAt) / HOUR;
  const warmup = Math.min(window * WARMUP_FRACTION, WARMUP_MAX_HOURS);
  const completed = s.scope - s.remaining;

  if (elapsed < warmup) {
    return {
      verdict: 'too_early',
      ...none,
      detail: `Only ${plural(elapsed, 'hour')} into the sprint. A rate read this early swings too far to forecast from.`,
    };
  }

  const rate = completed / elapsed;
  if (rate <= 0) {
    return {
      verdict: 'stalled',
      rate: 0,
      finishAt: null,
      slipHours: null,
      detail: `Nothing has closed in ${plural(elapsed, 'hour')}. There is no rate to project ${plural(s.remaining, unit)} from.`,
    };
  }

  const needed = s.remaining / rate;
  const finishAt = s.asOf + needed * HOUR;
  const slipHours = hours((finishAt - s.endsAt) / HOUR);
  const left = hours((s.endsAt - s.asOf) / HOUR);

  if (slipHours <= SLIP_TOLERANCE_HOURS) {
    return {
      verdict: 'on_track',
      rate: tidy(rate),
      finishAt: iso(finishAt),
      slipHours,
      detail:
        `${plural(s.remaining, unit)} left at ${tidy(rate)} ${unit}${tidy(rate) === 1 ? '' : 's'} an hour ` +
        `needs ${plural(needed, 'hour')}, and ${plural(left, 'hour')} remain.`,
    };
  }

  return {
    verdict: 'at_risk',
    rate: tidy(rate),
    finishAt: iso(finishAt),
    slipHours,
    detail:
      `${plural(s.remaining, unit)} left at ${tidy(rate)} ${unit}${tidy(rate) === 1 ? '' : 's'} an hour ` +
      `needs ${plural(needed, 'hour')}, but only ${plural(Math.max(0, left), 'hour')} remain: ` +
      `about ${plural(slipHours, 'hour')} past the end.`,
  };
}

/** An empty burndown, for a sprint that has never held anything. */
export function emptyBurndown(window: BurndownWindow): Burndown {
  return buildBurndown([], window);
}
