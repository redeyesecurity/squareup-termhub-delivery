#!/usr/bin/env node
/**
 * The columns of the cross-project board, checked deterministically (SQ-352).
 *
 * Every failure mode here is silent. A merged order that contradicts the
 * workflows it was built from renders as a perfectly ordinary board and quietly
 * teaches the wrong pipeline. A column dropped because two projects disagreed
 * about it takes its cards off the board with it. A column that claims a
 * project it does not belong to offers a drop the API answers with
 * `status_not_found`, after the card has already moved on screen.
 *
 *   node --experimental-strip-types scripts/board-columns-check.mjs
 */
import { mergeColumns } from '../src/lib/board-columns.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** One project's workflow, in the order given, as status rows. */
const workflow = (project_key, ...columns) =>
  columns.map(([name, category, color], position) => ({ project_key, name, category, position, color }));

const names = (cols) => cols.map((c) => c.name).join(' > ');
const at = (cols, name) => cols.findIndex((c) => c.id === name.toLowerCase());

const DEFAULT = [
  ['Open', 'todo', '#7A8AA8'],
  ['In Progress', 'in_progress', '#29A8E0'],
  ['In Review', 'in_progress', '#6E8AD6'],
  ['Done', 'done', '#34D399'],
];

// --- identity is the name, not the id ---------------------------------------
const twoDefaults = mergeColumns([...workflow('SQ', ...DEFAULT), ...workflow('CV', ...DEFAULT)]);
check('two projects with the same workflow make one set of columns',
  twoDefaults.length === 4, names(twoDefaults));
check('the merged column carries both projects',
  twoDefaults.every((c) => c.projects.join(',') === 'CV,SQ'));

const cased = mergeColumns([
  ...workflow('SQ', ['In Progress', 'in_progress', '#29A8E0']),
  ...workflow('CV', ['in progress', 'in_progress', '#29A8E0']),
]);
check('the same name in different case is one column',
  cased.length === 1, `(${cased.length} columns)`);

// --- order: the tie min(position) settles wrongly ----------------------------
// SQ: Open, In Review, Done.  CV: Open, Triage, In Review, Done.
// Triage and In Review both hold min position 1, so a `group by min(position)`
// settles the pair on something that is not the workflow, and half the time
// puts In Review before Triage, which no project agrees with.
const inserted = mergeColumns([
  ...workflow('SQ', ['Open', 'todo', '#7A8AA8'], ['In Review', 'in_progress', '#6E8AD6'], ['Done', 'done', '#34D399']),
  ...workflow('CV', ['Open', 'todo', '#7A8AA8'], ['Triage', 'todo', '#7A8AA8'], ['In Review', 'in_progress', '#6E8AD6'], ['Done', 'done', '#34D399']),
]);
check('a column one project inserts lands where that project puts it',
  at(inserted, 'Triage') > at(inserted, 'Open') && at(inserted, 'Triage') < at(inserted, 'In Review'),
  names(inserted));

// A project's order is total, so a pair it holds constrains the merge even when
// another project slots something between them.
const straddled = mergeColumns([
  ...workflow('SQ', ['Open', 'todo', '#7A8AA8'], ['Done', 'done', '#34D399']),
  ...workflow('CV', ['Open', 'todo', '#7A8AA8'], ['In Progress', 'in_progress', '#29A8E0'], ['Done', 'done', '#34D399']),
]);
check('a pair stays in order when another project inserts between them',
  at(straddled, 'Open') < at(straddled, 'In Progress') && at(straddled, 'In Progress') < at(straddled, 'Done'),
  names(straddled));

// The real workflow: three projects, one of which has renamed and re-positioned
// its middle. Every project's own order must survive.
const real = mergeColumns([
  ...workflow('SQ',
    ['Open', 'todo', '#7A8AA8'], ['In Progress', 'in_progress', '#29A8E0'],
    ['Waiting: QA', 'in_progress', '#A78BFA'], ['In Review', 'in_progress', '#6E8AD6'],
    ['Done', 'done', '#34D399']),
  ...workflow('CV',
    ['Open', 'todo', '#7A8AA8'], ['In Progress', 'in_progress', '#29A8E0'],
    ['In Review', 'in_progress', '#6E8AD6'], ['Done', 'done', '#34D399'], ['Closed', 'done', '#5C6880']),
  ...workflow('RE',
    ['Open', 'todo', '#7A8AA8'], ['Blocked', 'in_progress', '#FF9A3C'],
    ['In Progress', 'in_progress', '#29A8E0'], ['Done', 'done', '#34D399']),
]);
const agrees = [
  ['Open', 'In Progress'], ['In Progress', 'Waiting: QA'], ['Waiting: QA', 'In Review'],
  ['In Review', 'Done'], ['Done', 'Closed'], ['Open', 'Blocked'], ['Blocked', 'In Progress'],
];
check('every pair the projects agree on is in that order',
  agrees.every(([a, b]) => at(real, a) < at(real, b)), names(real));
check('every column appears exactly once',
  real.length === new Set(real.map((c) => c.id)).size && real.length === 7, `(${real.length})`);

// --- contradiction: a cycle, not a reason to drop a column -------------------
const contradicting = [
  ...workflow('SQ', ['Open', 'todo', '#7A8AA8'], ['Blocked', 'in_progress', '#FF9A3C'], ['In Review', 'in_progress', '#6E8AD6']),
  ...workflow('CV', ['Open', 'todo', '#7A8AA8'], ['In Review', 'in_progress', '#6E8AD6'], ['Blocked', 'in_progress', '#FF9A3C']),
];
const cycled = mergeColumns(contradicting);
check('two projects that disagree still get every column, once each',
  cycled.length === 3 && new Set(cycled.map((c) => c.id)).size === 3, names(cycled));
check('the columns they do agree on stay in order',
  at(cycled, 'Open') === 0, names(cycled));
check('the same contradiction merges the same way twice',
  names(mergeColumns(contradicting)) === names(cycled));
check('input order does not change the result',
  names(mergeColumns([...contradicting].reverse())) === names(cycled),
  names(mergeColumns([...contradicting].reverse())));

// --- reach: which projects may receive a drop -------------------------------
const partial = mergeColumns([
  ...workflow('SQ', ['Open', 'todo', '#7A8AA8'], ['Waiting: QA', 'in_progress', '#A78BFA'], ['Done', 'done', '#34D399']),
  ...workflow('CV', ['Open', 'todo', '#7A8AA8'], ['Done', 'done', '#34D399']),
]);
check('a column only one project has is still a column',
  at(partial, 'Waiting: QA') >= 0, names(partial));
check('it names only the project that has it',
  partial[at(partial, 'Waiting: QA')].projects.join(',') === 'SQ');
check('a shared column names both',
  partial[at(partial, 'Open')].projects.join(',') === 'CV,SQ');

// --- disagreement about a column's category ---------------------------------
// Wrong in the done direction reports another project's open work as finished,
// so a tie resolves to the less final reading.
const tied = mergeColumns([
  ...workflow('SQ', ['Verified', 'done', '#34D399']),
  ...workflow('CV', ['Verified', 'in_progress', '#29A8E0']),
]);
check('a split category resolves to the less final one',
  tied[0].category === 'in_progress', `(got ${tied[0].category})`);
const majority = mergeColumns([
  ...workflow('SQ', ['Verified', 'done', '#34D399']),
  ...workflow('CV', ['Verified', 'done', '#34D399']),
  ...workflow('RE', ['Verified', 'in_progress', '#29A8E0']),
]);
check('a clear majority still wins', majority[0].category === 'done', `(got ${majority[0].category})`);

// --- degenerate input -------------------------------------------------------
check('no statuses means no columns', mergeColumns([]).length === 0);
check('one project alone keeps its own order',
  names(mergeColumns(workflow('SQ', ...DEFAULT))) === 'Open > In Progress > In Review > Done');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
