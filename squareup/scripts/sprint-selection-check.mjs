#!/usr/bin/env node
/**
 * Which sprints reach the Perspective panel, checked deterministically (#88).
 *
 * The selection is narrowed in SQL and applied again in the pure helper, and it
 * is the helper the panel renders against. Every failure mode here is silent:
 * queued work reappearing on a page about today, two sprints from one project
 * both claiming to be "the previous one", the previous one picked by name so a
 * rename reorders history, or a sprint closed with issues still open reported
 * as a clean finish.
 *
 *   node --experimental-strip-types scripts/sprint-selection-check.mjs
 */
import { selectSprints, sprintOutcome } from '../src/lib/sprint-selection.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** A sprint row, defaulting to the fields the selection reads. */
const s = (sprint_id, project_key, seq, state, total = 0, done = 0) =>
  ({ sprint_id, project_key, seq, state, total, done });

const ids = (rows) => rows.map((r) => r.sprint_id).join(',');

// --- future sprints are gone ----------------------------------------------
const withFuture = selectSprints([
  s('today', 'SQ', 4, 'active'),
  s('queued', 'SQ', 5, 'future'),
]);
check('a queued sprint is not shown as running',
  withFuture.running.length === 1 && withFuture.running[0].sprint_id === 'today');
check('a queued sprint is not shown as the previous one either',
  withFuture.previous.length === 0, '(it has not happened yet)');

const futureOutranksPast = selectSprints([
  s('today', 'SQ', 4, 'active'),
  s('queued', 'SQ', 9, 'future'),
  s('yesterday', 'SQ', 3, 'completed'),
]);
check('a high-seq queued sprint does not displace the real previous one',
  futureOutranksPast.previous.length === 1 && futureOutranksPast.previous[0].sprint_id === 'yesterday',
  `(got ${ids(futureOutranksPast.previous)})`);

// --- active sprints ---------------------------------------------------------
const many = selectSprints([
  s('sq-today', 'SQ', 4, 'active'),
  s('caver-today', 'CAVER', 2, 'active'),
]);
check('every project with a running sprint contributes one',
  many.running.length === 2, `(${ids(many.running)})`);

// --- exactly one previous per project --------------------------------------
const history = selectSprints([
  s('today', 'SQ', 5, 'active'),
  s('d1', 'SQ', 2, 'completed'),
  s('d2', 'SQ', 3, 'completed'),
  s('d3', 'SQ', 4, 'completed'),
]);
check('only one previous sprint per project is kept',
  history.previous.length === 1, `(got ${ids(history.previous)})`);
check('the previous sprint is the highest seq, not the first or last seen',
  history.previous[0].sprint_id === 'd3');

const twoProjects = selectSprints([
  s('sq-today', 'SQ', 5, 'active'),
  s('sq-prev', 'SQ', 4, 'completed'),
  s('cv-today', 'CAVER', 2, 'active'),
  s('cv-prev', 'CAVER', 1, 'completed'),
]);
check('each project keeps its own previous sprint',
  twoProjects.previous.length === 2 && ids(twoProjects.previous) === 'sq-prev,cv-prev',
  `(${ids(twoProjects.previous)})`);

// --- ordered by seq, never by name -----------------------------------------
// Sprints are named by date, so sorting by name looks correct right up until
// somebody renames one. Here the names sort the OPPOSITE way to the seqs: a
// name sort returns "2026-09-01", the seq the sprint actually ran in returns
// "2025-01-02".
const renamed = selectSprints([
  { ...s('later-seq', 'SQ', 10, 'completed'), name: '2025-01-02' },
  { ...s('earlier-seq', 'SQ', 9, 'completed'), name: '2026-09-01' },
]);
check('previous is chosen by seq, so a misleading name cannot reorder history',
  renamed.previous.length === 1 && renamed.previous[0].sprint_id === 'later-seq',
  `(got ${renamed.previous[0].sprint_id}, named ${renamed.previous[0].name})`);

const outOfOrder = selectSprints([
  s('low', 'SQ', 1, 'completed'),
  s('high', 'SQ', 12, 'completed'),
  s('mid', 'SQ', 7, 'completed'),
]);
check('input order does not decide the previous sprint',
  outOfOrder.previous[0].sprint_id === 'high', `(got ${outOfOrder.previous[0].sprint_id})`);

// --- an unfinished previous still surfaces ---------------------------------
// The point of showing it at all: a sprint closed with work still open.
const leftOver = s('yesterday', 'SQ', 3, 'completed', 10, 6);
const carried = selectSprints([s('today', 'SQ', 4, 'active'), leftOver]);
check('a sprint closed with work outstanding is still surfaced',
  carried.previous.length === 1 && carried.previous[0].sprint_id === 'yesterday');
check('its outcome reads as unfinished, not as a clean close',
  sprintOutcome(leftOver) === 'left over', '(6 of 10, so 4 carried over)');

check('a sprint that finished everything reads as done',
  sprintOutcome({ total: 8, done: 8 }) === 'all done');
check('an empty sprint is neither finished nor unfinished',
  sprintOutcome({ total: 0, done: 0 }) === 'empty', '(0 of 0 is not 100%)');

// --- the empty cases --------------------------------------------------------
const nothing = selectSprints([]);
check('no sprints at all yields both lists empty',
  nothing.running.length === 0 && nothing.previous.length === 0);

const onlyHistory = selectSprints([s('d1', 'SQ', 1, 'completed', 4, 4)]);
check('history with nothing running still reports the previous sprint',
  onlyHistory.running.length === 0 && onlyHistory.previous.length === 1,
  '(the page says no sprint is running, and how the last one ended)');

const firstEver = selectSprints([s('today', 'SQ', 1, 'active')]);
check('a first-ever sprint has no previous to report',
  firstEver.running.length === 1 && firstEver.previous.length === 0);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
