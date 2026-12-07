#!/usr/bin/env node
/**
 * The Perspective activity chart's series builder, checked deterministically (#252).
 *
 * Every failure here is silent on screen: a window that does not zero-fill
 * renders a chart with gaps that read as "no data" instead of "empty day", a
 * done->done move miscounted as a close inflates the headline, and an unknown
 * status silently dropped into `done` would make a renamed-away status look
 * like finished work.
 *
 *   node --experimental-strip-types scripts/activity-series-check.mjs
 */
import { buildActivitySeries } from '../src/lib/activity-series.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** todo/in_progress/waiting/done by name, 'Mystery' unmapped on purpose. */
const categoryOf = (name) => {
  const n = name.trim().toLowerCase();
  if (n.startsWith('waiting')) return 'waiting';
  if (n === 'backlog' || n === 'todo') return 'todo';
  if (n === 'in progress' || n === 'in review') return 'in_progress';
  if (n === 'done') return 'done';
  return 'unknown';
};

const NOW = '2026-09-19T12:00:00.000Z';

console.log('window fill');
{
  const s = buildActivitySeries([], { days: 7, now: NOW, categoryOf });
  check('7 days back, zero-filled', s.days.length === 7);
  check('every day starts at zero', s.days.every((d) => d.opened === 0 && d.closed === 0 && d.reopened === 0));
  check('window ends today (UTC)', s.days[6].date === '2026-09-19');
  check('window starts 6 days earlier', s.days[0].date === '2026-09-13');
  check('net is all zeros', s.net.every((n) => n === 0) && s.net.length === 7);
}

console.log('day boundary');
{
  const s = buildActivitySeries(
    [
      { kind: 'issue.created', at: '2026-09-18T23:59:59.000Z' },
      { kind: 'issue.created', at: '2026-09-19T00:00:00.000Z' },
    ],
    { days: 3, now: NOW, categoryOf }
  );
  const day18 = s.days.find((d) => d.date === '2026-09-18');
  const day19 = s.days.find((d) => d.date === '2026-09-19');
  check('23:59:59Z lands on the earlier day', day18.opened === 1);
  check('00:00:00Z lands on the next day, not the same bucket', day19.opened === 1);
  check('neither day double-counts the other', day18.opened + day19.opened === 2);
}

console.log('opened');
{
  const s = buildActivitySeries(
    [{ kind: 'issue.created', at: '2026-09-19T01:00:00.000Z' }],
    { days: 1, now: NOW, categoryOf }
  );
  check('issue.created counts as opened', s.days[0].opened === 1);
  check('totals mirror the single day', s.totals.opened === 1);
}

console.log('closed vs reopened');
{
  const events = [
    // Backlog -> Done: a close.
    { kind: 'issue.transitioned', field: 'status', from: 'Backlog', to: 'Done', at: '2026-09-19T01:00:00.000Z' },
    // Done -> In Progress: a reopen.
    { kind: 'issue.transitioned', field: 'status', from: 'Done', to: 'In Progress', at: '2026-09-19T02:00:00.000Z' },
    // No recorded origin (webhook close path): still a close, unrecorded reads as not-done.
    { kind: 'issue.transitioned', field: 'status', from: null, to: 'Done', at: '2026-09-19T03:00:00.000Z' },
  ];
  const s = buildActivitySeries(events, { days: 1, now: NOW, categoryOf });
  check('backlog to done is a close', s.days[0].closed === 2, `got ${s.days[0].closed}`);
  check('done to in-progress is a reopen', s.days[0].reopened === 1);
  check('the reopen is not also counted as a close', s.days[0].closed === 2);
  check('every transition still counts as a move', s.days[0].moves.done === 2 && s.days[0].moves.in_progress === 1);
}

console.log('done -> done is a move, not a close');
{
  const s = buildActivitySeries(
    [{ kind: 'issue.transitioned', field: 'status', from: 'Done', to: 'Done', at: '2026-09-19T01:00:00.000Z' }],
    { days: 1, now: NOW, categoryOf }
  );
  check('counts as a move into done', s.days[0].moves.done === 1);
  check('does not count as a close', s.days[0].closed === 0);
  check('does not count as a reopen', s.days[0].reopened === 0);
}

console.log('unknown statuses are ignored');
{
  const events = [
    { kind: 'issue.transitioned', field: 'status', from: 'Backlog', to: 'Mystery', at: '2026-09-19T01:00:00.000Z' },
    { kind: 'issue.transitioned', field: 'status', from: 'Mystery', to: 'Done', at: '2026-09-19T02:00:00.000Z' },
  ];
  const s = buildActivitySeries(events, { days: 1, now: NOW, categoryOf });
  const moveTotal = s.days[0].moves.todo + s.days[0].moves.in_progress + s.days[0].moves.waiting + s.days[0].moves.done;
  check('a move INTO an unknown status is dropped, not miscounted', moveTotal === 1, `moves ${JSON.stringify(s.days[0].moves)}`);
  check('a move FROM an unknown status into done still counts as a move', s.days[0].moves.done === 1);
  // The rule is "to maps to done and from does not map to done": an unknown
  // origin is not done, so this still reads as a close.
  check('an unknown (not-done) origin moving to done still counts as a close', s.days[0].closed === 1);
}

console.log('waiting category (gate-stage.ts naming convention)');
{
  const events = [
    { kind: 'issue.transitioned', field: 'status', from: 'In Progress', to: 'Waiting: QA', at: '2026-09-19T01:00:00.000Z' },
  ];
  const s = buildActivitySeries(events, { days: 1, now: NOW, categoryOf });
  check('a Waiting: * status lands in the waiting bucket', s.days[0].moves.waiting === 1);
}

console.log('non-status fields and other kinds are ignored');
{
  const events = [
    { kind: 'issue.transitioned', field: 'assignee', from: 'a', to: 'b', at: '2026-09-19T01:00:00.000Z' },
    { kind: 'issue.commented', at: '2026-09-19T01:00:00.000Z' },
  ];
  const s = buildActivitySeries(events, { days: 1, now: NOW, categoryOf });
  const day = s.days[0];
  check('no counters move for unrelated events', day.opened === 0 && day.closed === 0 && day.reopened === 0
    && day.moves.todo === 0 && day.moves.in_progress === 0 && day.moves.waiting === 0 && day.moves.done === 0);
}

console.log('totals equal the sum of days');
{
  const events = [
    { kind: 'issue.created', at: '2026-09-17T10:00:00.000Z' },
    { kind: 'issue.created', at: '2026-09-18T10:00:00.000Z' },
    { kind: 'issue.transitioned', field: 'status', from: 'Backlog', to: 'Done', at: '2026-09-19T10:00:00.000Z' },
    { kind: 'issue.transitioned', field: 'status', from: 'Done', to: 'Backlog', at: '2026-09-19T11:00:00.000Z' },
  ];
  const s = buildActivitySeries(events, { days: 5, now: NOW, categoryOf });
  const sum = (pick) => s.days.reduce((n, d) => n + pick(d), 0);
  check('opened totals match', s.totals.opened === sum((d) => d.opened));
  check('closed totals match', s.totals.closed === sum((d) => d.closed));
  check('reopened totals match', s.totals.reopened === sum((d) => d.reopened));
  check('moves.todo totals match', s.totals.moves.todo === sum((d) => d.moves.todo));
  check('moves.done totals match', s.totals.moves.done === sum((d) => d.moves.done));
  check('net has one entry per day', s.net.length === s.days.length);
  check('net is a running total of opened minus closed', s.net[s.net.length - 1] === s.totals.opened - s.totals.closed);
}

console.log('events outside the window do not leak in');
{
  const s = buildActivitySeries(
    [{ kind: 'issue.created', at: '2026-09-01T00:00:00.000Z' }],
    { days: 3, now: NOW, categoryOf }
  );
  check('an event before the window is dropped', s.totals.opened === 0);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
