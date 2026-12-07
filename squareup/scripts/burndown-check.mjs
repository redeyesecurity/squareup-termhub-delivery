#!/usr/bin/env node
/**
 * The sprint burndown, reconstructed from the event stream, checked
 * deterministically (SQ-11).
 *
 * Every failure mode here is silent, and most of them are flattering, which is
 * why each one is asserted rather than eyeballed on a chart:
 *
 *   - Building the series from current sprint membership shows every COMPLETED
 *     sprint burning cleanly to zero, because completing a sprint reparents the
 *     work that did not finish. The one shape a burndown exists to show is the
 *     one that disappears first.
 *   - Reading a status change with no recorded origin as "it was already done"
 *     erases the step down that the event represents. The GitHub webhook's
 *     close path records only the destination, so this is a real row.
 *   - Rebasing the ideal line on every scope change makes a sprint permanently
 *     on track, which is the same as having no reference line at all.
 *   - A rate read ten minutes into a day-long sprint forecasts a finish before
 *     lunch. A forecast that swings that far is one nobody believes later.
 *   - A stalled sprint divides by a rate of zero. "Finishes at Infinity" and
 *     "finishes now" are both wrong and both render.
 *
 *   node --experimental-strip-types scripts/burndown-check.mjs
 */
import {
  SLIP_TOLERANCE_HOURS, WARMUP_FRACTION, WARMUP_MAX_HOURS,
  buildBurndown, burndownMeasure,
} from '../src/lib/burndown.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const SPRINT = 'sprint-a';
const NEXT = 'sprint-b';
const DAY = '2026-08-29';
const T = (h, m = 0) => `${DAY}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;

/** A one-day sprint, nine hours in. */
const window = (over = {}) => ({
  sprintId: SPRINT,
  startedAt: T(8),
  endsAt: T(18),
  asOf: T(17),
  // The zone the three instants above were resolved in (#195, SQ-1422). It
  // changes nothing here, where the window is given as instants already, and
  // the series carries it through for the chart's axis to stamp in.
  timezone: 'UTC',
  ...over,
});

/** One ticket, defaulting to committed at the start, three points, still open. */
const item = (key, over = {}) => ({
  key,
  title: `ticket ${key}`,
  points: 3,
  createdAt: T(7),
  sprintNow: SPRINT,
  stateNow: 'open',
  sprintChanges: [],
  statusChanges: [],
  ...over,
});

/** A ticket that moved to done at `at` and is still done. */
const closed = (key, at, over = {}) =>
  item(key, { stateNow: 'done', statusChanges: [{ at, from: 'open' }], ...over });

const seriesAt = (b, at) => b.points.find((p) => p.at === new Date(at).toISOString());

// --- the shape of the line --------------------------------------------------
const plain = buildBurndown(
  [closed('SQ-1', T(10)), closed('SQ-2', T(12)), item('SQ-3'), item('SQ-4')],
  window()
);
check('opening scope is everything the sprint held when it started',
  plain.opening === 12, `(${plain.opening} points)`);
check('remaining falls as work closes',
  seriesAt(plain, T(9)).remaining === 12
  && seriesAt(plain, T(11)).remaining === 9
  && seriesAt(plain, T(13)).remaining === 6,
  `(${seriesAt(plain, T(9)).remaining} -> ${seriesAt(plain, T(11)).remaining} -> ${seriesAt(plain, T(13)).remaining})`);
check('scope and remaining account for completed at every point',
  plain.points.filter((p) => p.scope !== null).every((p) => p.completed === p.scope - p.remaining));
check('the last reading is the exact instant asked about, not a bucket edge',
  plain.points.some((p) => p.at === new Date(T(17)).toISOString()),
  '(a burndown read at 17:00 has to answer for 17:00)');
check('nothing is measured after that instant',
  plain.points.filter((p) => Date.parse(p.at) > Date.parse(T(17)))
    .every((p) => p.remaining === null && p.scope === null),
  '(the future has an ideal line and no readings)');
check('the ideal line still runs to the end of the sprint',
  plain.points.every((p) => typeof p.ideal === 'number')
  && plain.points[plain.points.length - 1].ideal === 0);
check('the ideal line starts at the opening scope',
  plain.points[0].ideal === plain.opening, `(${plain.points[0].ideal})`);
check('a day-long sprint is sampled often enough to read as a line',
  plain.points.length >= 12 && plain.points.length <= 60, `(${plain.points.length} points)`);

// --- a completed sprint, whose unfinished work was reparented ---------------
// The failure this exists to catch. `SQ-6` did not finish, so completing the
// sprint moved it to the next one. Read off current membership it was never
// here, and the sprint reports a clean burn to zero.
const reparented = buildBurndown(
  [
    closed('SQ-5', T(11)),
    item('SQ-6', { sprintNow: NEXT, sprintChanges: [{ at: T(18, 1), from: SPRINT }] }),
  ],
  window({ asOf: T(18) })
);
check('work carried out of a completed sprint still counts inside it',
  seriesAt(reparented, T(12)).remaining === 3,
  `(${seriesAt(reparented, T(12)).remaining} points, and 0 would be the flattering answer)`);
check('a sprint that did not finish its work does not burn to zero',
  reparented.remaining === 3, `(${reparented.remaining} left at the close)`);
check('the close moving it out is not reported as a mid-sprint scope change',
  reparented.scopeChanges.length === 0,
  '(the sprint is stamped completed before the move, so the row lands outside the window)');

// --- work added mid-sprint --------------------------------------------------
// Twenty-six points went into a running sprint at 07:15 on 2026-08-29, so this
// is a real shape and not a hypothetical one.
const added = buildBurndown(
  [
    item('SQ-1'),
    item('SQ-7', { points: 5, createdAt: T(6), sprintNow: SPRINT, sprintChanges: [{ at: T(12), from: null }] }),
  ],
  window()
);
check('work pulled in mid-sprint is absent before it arrived',
  seriesAt(added, T(11)).scope === 3, `(${seriesAt(added, T(11)).scope})`);
check('and present afterwards',
  seriesAt(added, T(13)).scope === 8, `(${seriesAt(added, T(13)).scope})`);
check('the ideal line does not rebase on the new scope',
  added.points[0].ideal === 3 && added.opening === 3,
  '(an ideal line that follows scope is a line the sprint is always on)');
check('the arrival is annotated with the ticket that moved',
  added.scopeChanges.length === 1
  && added.scopeChanges[0].key === 'SQ-7'
  && added.scopeChanges[0].direction === 'in'
  && added.scopeChanges[0].amount === 5,
  `(${JSON.stringify(added.scopeChanges)})`);

const born = buildBurndown([item('SQ-1'), item('SQ-8', { createdAt: T(14) })], window());
check('a ticket filed straight into a running sprint counts from when it was filed',
  seriesAt(born, T(13)).scope === 3 && seriesAt(born, T(15)).scope === 6,
  `(${seriesAt(born, T(13)).scope} -> ${seriesAt(born, T(15)).scope})`);
check('and its arrival is a scope change too, though no event moved it',
  born.scopeChanges.length === 1 && born.scopeChanges[0].key === 'SQ-8',
  '(it has no sprint_changed row to read, only a creation time)');

const pulled = buildBurndown(
  [item('SQ-1'), item('SQ-9', { sprintNow: null, sprintChanges: [{ at: T(13), from: SPRINT }] })],
  window()
);
check('work pulled back out mid-sprint stops counting',
  seriesAt(pulled, T(12)).scope === 6 && seriesAt(pulled, T(14)).scope === 3,
  `(${seriesAt(pulled, T(12)).scope} -> ${seriesAt(pulled, T(14)).scope})`);
check('and is annotated as leaving',
  pulled.scopeChanges.length === 1 && pulled.scopeChanges[0].direction === 'out');

// --- reading history backwards ---------------------------------------------
const reopened = buildBurndown(
  [item('SQ-1', { stateNow: 'open', statusChanges: [{ at: T(10), from: 'open' }, { at: T(14), from: 'done' }] })],
  window()
);
check('a ticket reopened mid-sprint burns down and then back up',
  seriesAt(reopened, T(9)).remaining === 3
  && seriesAt(reopened, T(11)).remaining === 0
  && seriesAt(reopened, T(15)).remaining === 3,
  `(${seriesAt(reopened, T(9)).remaining} -> ${seriesAt(reopened, T(11)).remaining} -> ${seriesAt(reopened, T(15)).remaining})`);

// The GitHub webhook closes a ticket and records only the destination status.
const webhookClose = buildBurndown(
  [item('SQ-1', { stateNow: 'done', statusChanges: [{ at: T(12), from: null }] })],
  window()
);
check('a close with no recorded origin still reads as open beforehand',
  seriesAt(webhookClose, T(11)).remaining === 3 && seriesAt(webhookClose, T(13)).remaining === 0,
  '(reading the missing origin as done would erase the step the event records)');

const late = buildBurndown([closed('SQ-1', T(20))], window({ asOf: T(17) }));
check('a change made after the reading does not leak backwards into it',
  late.remaining === 3, `(${late.remaining})`);

// --- what the axis counts ---------------------------------------------------
check('a sprint with estimates burns down in points',
  burndownMeasure([item('SQ-1')]) === 'points');
check('a sprint with none burns down in issues',
  burndownMeasure([item('SQ-1', { points: null })]) === 'issues');
check('a partly estimated sprint still reads in points',
  burndownMeasure([item('SQ-1'), item('SQ-2', { points: null })]) === 'points',
  '(switching to a head count would throw away the estimates that exist)');
const unpointed = buildBurndown([item('SQ-1', { points: null }), closed('SQ-2', T(11), { points: null })], window());
check('an unestimated sprint counts one per item',
  unpointed.measure === 'issues' && unpointed.opening === 2 && unpointed.remaining === 1,
  `(${unpointed.opening} held, ${unpointed.remaining} left)`);

// --- the forecast -----------------------------------------------------------
const ahead = buildBurndown(
  [closed('SQ-1', T(9)), closed('SQ-2', T(10)), closed('SQ-3', T(11)), item('SQ-4')],
  window({ asOf: T(12) })
);
check('a sprint burning faster than the clock is on track',
  ahead.forecast.verdict === 'on_track', `(${ahead.forecast.detail})`);
check('and it says when the work runs out',
  typeof ahead.forecast.finishAt === 'string' && ahead.forecast.slipHours < 0,
  `(${ahead.forecast.finishAt}, ${ahead.forecast.slipHours}h)`);

const behind = buildBurndown(
  [closed('SQ-1', T(15)), item('SQ-2'), item('SQ-3'), item('SQ-4'), item('SQ-5')],
  window({ asOf: T(16) })
);
check('a sprint that cannot finish at its own rate is at risk',
  behind.forecast.verdict === 'at_risk', `(${behind.forecast.detail})`);
check('and the line says how far past the end it lands',
  behind.forecast.slipHours > SLIP_TOLERANCE_HOURS && /past the end/.test(behind.forecast.detail),
  `(${behind.forecast.slipHours} hours)`);

const stalled = buildBurndown([item('SQ-1'), item('SQ-2')], window({ asOf: T(16) }));
check('a sprint where nothing has closed is stalled, not late',
  stalled.forecast.verdict === 'stalled', `(${stalled.forecast.detail})`);
check('a stalled sprint offers no finish time at all',
  stalled.forecast.finishAt === null && stalled.forecast.slipHours === null,
  '(dividing the remainder by a rate of zero renders as Infinity or as "now", and both are wrong)');

const early = buildBurndown([closed('SQ-1', T(8, 10)), item('SQ-2')], window({ asOf: T(8, 20) }));
check('a rate read minutes into the sprint is not forecast from',
  early.forecast.verdict === 'too_early' && early.forecast.finishAt === null,
  `(warmup is ${WARMUP_FRACTION * 100} percent of the window, capped at ${WARMUP_MAX_HOURS} hours)`);
check('the warmup is capped so a long sprint is not silent for days',
  buildBurndown([closed('SQ-1', T(9)), item('SQ-2')],
    { sprintId: SPRINT, startedAt: T(8), endsAt: '2026-09-12T18:00:00.000Z', asOf: T(17), timezone: 'UTC' })
    .forecast.verdict !== 'too_early',
  '(a fortnight-long sprint would otherwise wait a day and a half)');

const finished = buildBurndown([closed('SQ-1', T(10)), closed('SQ-2', T(11))], window());
check('a sprint that finished everything says so rather than forecasting',
  finished.forecast.verdict === 'finished' && finished.remaining === 0,
  `(${finished.forecast.detail})`);
const emptySprint = buildBurndown([], window());
check('a sprint holding nothing has nothing to burn down',
  emptySprint.forecast.verdict === 'empty' && emptySprint.opening === 0,
  `(${emptySprint.forecast.detail})`);
check('an empty sprint still returns a series rather than nothing',
  emptySprint.points.length > 0 && emptySprint.points.every((p) => p.ideal === 0),
  '(a chart that vanishes reads as a broken page)');

// --- windows that are not well formed ---------------------------------------
const overrun = buildBurndown([item('SQ-1'), closed('SQ-2', T(12))], window({ asOf: '2026-08-30T04:00:00.000Z' }));
check('a sprint running past its due date is still plotted past it',
  Date.parse(overrun.points[overrun.points.length - 1].at) >= Date.parse('2026-08-30T04:00:00.000Z'),
  '(cutting the series off at the end date hides the overrun the forecast is about)');
check('the ideal line stays at zero rather than going negative',
  overrun.points.every((p) => p.ideal >= 0));
const noEnd = buildBurndown([item('SQ-1')], window({ endsAt: T(8) }));
check('a sprint with no usable end date still renders',
  noEnd.points.length > 0 && Number.isFinite(Date.parse(noEnd.endsAt)),
  '(sprints carry nullable dates, and a chart is not the place to find that out)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
