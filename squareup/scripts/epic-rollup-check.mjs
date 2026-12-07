#!/usr/bin/env node
/**
 * Pure checks for the epic child rollup (issue #225). No database: the rollup is
 * a pure function, so this runs anywhere, like burndown-check.mjs.
 *
 *   node scripts/epic-rollup-check.mjs
 */
import { epicRollup, isBlockedName } from '../src/lib/epic-rollup.ts';

let failed = 0;
const ok = (cond, msg) => { if (!cond) { failed++; console.error(`FAIL: ${msg}`); } };

// A mixed epic: 1 done (pointed), 1 in-progress blocked, 1 todo, 1 done unpointed.
const children = [
  { status_category: 'done', status_name: 'Done', story_points: 3 },
  { status_category: 'in_progress', status_name: 'Blocked', story_points: 5 },
  { status_category: 'todo', status_name: 'Open', story_points: 2 },
  { status_category: 'done', status_name: 'Merged', story_points: null },
];
const r = epicRollup(children);

ok(r.total === 4, `total is 4, got ${r.total}`);
ok(r.done === 2, `done is 2, got ${r.done}`);
ok(r.blocked === 1, `blocked is 1, got ${r.blocked}`);
ok(r.hasPoints === true, 'hasPoints true when any child is pointed');
ok(r.totalPoints === 10, `totalPoints 10, got ${r.totalPoints}`);
ok(r.donePoints === 3, `donePoints counts only done+pointed, got ${r.donePoints}`);
// slices are ordered todo, in_progress, done and drop empties
ok(r.slices.map((s) => s.category).join(',') === 'todo,in_progress,done',
   `slice order wrong: ${r.slices.map((s) => s.category).join(',')}`);
ok(r.slices.every((s) => s.count > 0), 'empty slices dropped');

// A done ticket that once read blocked is not counted blocked.
const r2 = epicRollup([{ status_category: 'done', status_name: 'Blocked', story_points: null }]);
ok(r2.blocked === 0, 'a done child is never counted blocked');
ok(r2.hasPoints === false, 'hasPoints false when nothing is pointed');

// Empty epic.
const r3 = epicRollup([]);
ok(r3.total === 0 && r3.slices.length === 0, 'empty epic rolls up to nothing');

ok(isBlockedName('Blocked') && isBlockedName('on hold') && !isBlockedName('In Progress'),
   'isBlockedName matches blocked names only');

// SQ-1339 / #296: the database delivers numeric as a string. Fed "5.0"-style
// values the rollup must SUM; before the fix it concatenated to '05.08.0'.
// Mutating the coercion back to `c.story_points ?? 0` reds these two lines.
const r4 = epicRollup([
  { status_category: 'done', status_name: 'Done', story_points: '5.0' },
  { status_category: 'todo', status_name: 'Open', story_points: '8.0' },
  { status_category: 'todo', status_name: 'Open', story_points: null },
]);
ok(r4.totalPoints === 13, `string points sum to 13, got ${JSON.stringify(r4.totalPoints)}`);
ok(r4.donePoints === 5, `string done points sum to 5, got ${JSON.stringify(r4.donePoints)}`);
ok(epicRollup([{ status_category: 'todo', status_name: 'Open', story_points: 'x' }]).totalPoints === 0,
   'unparseable points count as 0, not NaN');

if (failed) { console.error(`epic-rollup-check: ${failed} failed`); process.exit(1); }
console.log('epic-rollup-check OK');
