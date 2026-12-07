#!/usr/bin/env node
/**
 * The pie must agree with the number beside it, and must never lie (#162).
 *
 * Imports the REAL function the page renders from, not a copy: the bug this
 * guards is arithmetic, not markup. Segments that do not fill the circle draw a
 * smaller sprint than exists, and a blocked issue counted twice draws a sprint
 * that is busier than it is.
 */
import { sprintShape } from '../src/lib/sprint-shape.mjs';

const fails = [];
const ok = (m) => console.log(`  ok    ${m}`);
const sum = (s) => s.segments.reduce((n, x) => n + x.value, 0);
const seg = (s, k) => s.segments.find((x) => x.key === k).value;

// The case that made this worth building: 0% complete, most of the weight
// already moving. CAVER on 2026-08-30.
const inflight = sprintShape({
  total: 22, done: 3, in_progress: 11, blocked: 2,
  points: 64, done_points: 0, in_progress_points: 30, blocked_points: 2,
});
// Blocked shares the in_progress CATEGORY, so the ISSUE-COUNT path has to
// subtract it: 5 in_progress here includes the 3 blocked, leaving 2 moving.
const unpointed = sprintShape({
  total: 10, done: 2, in_progress: 5, blocked: 3,
  points: 0, done_points: 0, in_progress_points: 0, blocked_points: 0,
});
const empty = sprintShape({
  total: 0, done: 0, in_progress: 0, blocked: 0,
  points: 0, done_points: 0, in_progress_points: 0, blocked_points: 0,
});
const finished = sprintShape({
  total: 4, done: 4, in_progress: 0, blocked: 0,
  points: 8, done_points: 8, in_progress_points: 0, blocked_points: 0,
});

for (const [name, s] of Object.entries({ inflight, unpointed, empty, finished })) {
  if (s.total > 0 && sum(s) !== s.total) {
    fails.push(`${name}: segments sum to ${sum(s)} but the sprint total is ${s.total}. ` +
      'A pie whose slices do not fill the circle draws a smaller sprint than exists.');
  }
  if (s.segments.some((x) => x.value < 0)) {
    fails.push(`${name}: a negative segment renders as an inverted arc`);
  }
}
if (!fails.length) ok('every segment set fills the circle exactly, none negative');

if (seg(inflight, 'done') !== 0) {
  fails.push('inflight: expected 0 done points');
} else if (seg(inflight, 'in_progress') !== 30) {
  fails.push(`inflight: expected 30 in-progress points, got ${seg(inflight, 'in_progress')}`);
} else if (seg(inflight, 'todo') !== 32) {
  fails.push(`inflight: expected 32 not-started points, got ${seg(inflight, 'todo')}`);
} else {
  ok('a 0%-complete sprint still shows its in-flight weight instead of an empty pie');
}

if (seg(unpointed, 'blocked') !== 3) {
  fails.push(`unpointed: expected 3 blocked, got ${seg(unpointed, 'blocked')}`);
} else if (seg(unpointed, 'in_progress') !== 2) {
  fails.push('unpointed: blocked issues are double-counted as in progress ' +
    `(got ${seg(unpointed, 'in_progress')}, expected 2)`);
} else {
  ok('a blocked issue is counted once, not as blocked AND in progress');
}

if (unpointed.byPoints) fails.push('unpointed: must fall back to issue count');
else ok('an unpointed sprint falls back to issue count, matching the headline number');

if (empty.total !== 0 || sum(empty) !== 0) {
  fails.push('empty: an empty sprint must be empty, never 100% of anything');
} else {
  ok('an empty sprint draws empty rather than complete');
}

if (seg(finished, 'done') !== 8 || finished.segments.filter((x) => x.value > 0).length !== 1) {
  fails.push('finished: a completed sprint should be one full segment');
} else {
  ok('a finished sprint is a single full segment');
}

console.log();
if (fails.length) { for (const f of fails) console.error(`  FAIL  ${f}`); process.exit(1); }
console.log('sprint-shape-check: OK');
