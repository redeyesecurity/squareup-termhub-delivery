#!/usr/bin/env node
/**
 * The active-sprint headline percentage, checked deterministically (#88).
 *
 * This figure sits at the top of Perspective, so a quiet mistake in it is read
 * as fact all day. The failure modes are all silent ones: counting a queued or
 * finished sprint, averaging percentages instead of summing the work, reporting
 * issue count while the sprint is estimated in points, or dividing by zero and
 * showing 0% for a sprint that simply has nothing in it.
 *
 *   node --experimental-strip-types scripts/sprint-progress-check.mjs
 */
import { activeSprintProgress } from '../src/lib/sprint-progress.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** A sprint row, defaulting to the fields the rollup reads. */
const s = (state, total, done, points = 0, done_points = 0) => ({ state, total, done, points, done_points });

// --- which sprints count ---------------------------------------------------
const onlyFuture = activeSprintProgress([s('future', 10, 0), s('future', 4, 4)]);
check('a queued sprint is not progress', onlyFuture.percent === null && onlyFuture.active === 0);

const onlyDone = activeSprintProgress([s('completed', 8, 8)]);
check('a finished sprint is not progress', onlyDone.percent === null && onlyDone.active === 0);

const mixed = activeSprintProgress([s('active', 4, 1), s('future', 100, 0), s('completed', 50, 50)]);
check('future and completed are excluded from the active figure',
  mixed.active === 1 && mixed.done === 1 && mixed.total === 4 && mixed.percent === 25,
  `(${mixed.done}/${mixed.total} = ${mixed.percent}%)`);

// --- which measure ---------------------------------------------------------
const pointed = activeSprintProgress([s('active', 6, 5, 24, 19)]);
check('points are preferred when the sprint has them',
  pointed.measure === 'points' && pointed.done === 19 && pointed.total === 24 && pointed.percent === 79,
  `(the same sprint is 5/6 = 83% by issues)`);

const unpointed = activeSprintProgress([s('active', 6, 5)]);
check('issue count is the fallback when nothing is estimated',
  unpointed.measure === 'issues' && unpointed.done === 5 && unpointed.total === 6 && unpointed.percent === 83);

const half = activeSprintProgress([s('active', 4, 2, 10, 3), s('active', 4, 2)]);
check('a partly estimated active set still reads in points, estimates are not dropped',
  half.measure === 'points' && half.total === 10 && half.done === 3);

// --- more than one active sprint -------------------------------------------
const two = activeSprintProgress([s('active', 0, 0, 10, 1), s('active', 0, 0, 30, 29)]);
check('multiple active sprints are summed, not averaged',
  two.active === 2 && two.done === 30 && two.total === 40 && two.percent === 75,
  '(a mean of 10% and 97% would say 53%)');

const lopsided = activeSprintProgress([s('active', 1, 1, 1, 1), s('active', 99, 0, 99, 0)]);
check('a tiny finished sprint cannot mask a large untouched one',
  lopsided.percent === 1, `(got ${lopsided.percent}%, a mean would say 50%)`);

// --- nothing to divide by --------------------------------------------------
const empty = activeSprintProgress([]);
check('no sprints at all gives no percentage', empty.percent === null && empty.measure === null);

const started = activeSprintProgress([s('active', 0, 0)]);
check('an ACTIVE but empty sprint gives null, never 0%',
  started.percent === null && started.active === 1, '(0% would read as "started, nothing done")');

const zeroDone = activeSprintProgress([s('active', 5, 0)]);
check('a real 0% is still reported as 0, not null', zeroDone.percent === 0);

const allDone = activeSprintProgress([s('active', 5, 5, 20, 20)]);
check('a finished-but-still-open sprint reads 100%', allDone.percent === 100);

// --- arithmetic ------------------------------------------------------------
const rounds = activeSprintProgress([s('active', 3, 1)]);
check('the percentage is rounded, not truncated or left long', rounds.percent === 33);

const nully = activeSprintProgress([
  { state: 'active', total: 4, done: 2, points: null, done_points: null },
]);
check('a null points column counts as zero rather than poisoning the sum',
  nully.measure === 'issues' && nully.percent === 50);

// --- never full with work outstanding (SQ-1335) ----------------------------
// CAVER S10: 274 items, 25 pointed and all done, 18 open and none pointed.
// Points read 144 of 144 = 100% while the sprint had 18 items left.
const s10 = activeSprintProgress([s('active', 274, 256, 144, 144)]);
check('unpointed open items cannot let the points figure read 100%',
  s10.percent === 93 && s10.open === 18 && s10.measure === 'points',
  `(got ${s10.percent}% with ${s10.open} open)`);

const nearly = activeSprintProgress([s('active', 1000, 999)]);
check('rounding cannot carry 99.9% to 100 with an item open',
  nearly.percent === 99 && nearly.open === 1, `(got ${nearly.percent}%)`);

const finished = activeSprintProgress([s('active', 3, 3, 0, 0)]);
check('a genuinely finished sprint still reads 100 with nothing open',
  finished.percent === 100 && finished.open === 0);

const twoOpen = activeSprintProgress([s('active', 4, 4, 10, 10), s('active', 2, 0)]);
check('open items in an unpointed second sprint pull the headline down',
  twoOpen.percent === 67 && twoOpen.open === 2, `(got ${twoOpen.percent}%)`);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
