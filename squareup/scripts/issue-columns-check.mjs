#!/usr/bin/env node
/**
 * The issues-list column registry, checked deterministically (SQ-867).
 *
 * Every failure here is silent in the browser. A cookie that survives a deploy
 * which removed a column renders a list missing whatever else was selected,
 * with no error. A locked column dropped by a hand-edited cookie renders rows
 * with no key and no title, which reads as "no results" rather than as a broken
 * preference. And a direction that inherits from the previous column gives you
 * "smallest points first" on a first click, which nobody ever means.
 *
 *   node --experimental-strip-types scripts/issue-columns-check.mjs
 */
import {
  ISSUE_COLUMNS, visibleColumns, serializeColumns, nextDir,
} from '../src/lib/issue-columns.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const ids = (cols) => cols.map((c) => c.id);
const LOCKED = ISSUE_COLUMNS.filter((c) => c.locked).map((c) => c.id);
const DEFAULTS = ISSUE_COLUMNS.filter((c) => c.byDefault || c.locked).map((c) => c.id);

console.log('registry shape');
check('there is at least one locked column', LOCKED.length > 0, `locked: ${LOCKED.join(', ')}`);
check('title is locked, a row without it is empty', LOCKED.includes('title'));
check('every column id is unique',
  new Set(ISSUE_COLUMNS.map((c) => c.id)).size === ISSUE_COLUMNS.length);
check('every sortable column names a real order value',
  ISSUE_COLUMNS.filter((c) => c.order).every((c) => typeof c.order === 'string' && c.order.length > 0));
check('exactly one flexible column (width null), or the row cannot fill',
  ISSUE_COLUMNS.filter((c) => c.width === null).length === 1);

console.log('\nvisibleColumns');
check('absent cookie gives the defaults', ids(visibleColumns(undefined)).join() === DEFAULTS.join());
check('empty cookie gives the defaults, not an empty row',
  ids(visibleColumns('')).join() === DEFAULTS.join());
check('a cookie of only unknown ids gives the defaults, not an empty row',
  ids(visibleColumns('nope,gone,removed')).join() === DEFAULTS.join());
check('an unknown id is dropped and the known ones survive',
  ids(visibleColumns('points,removed_in_a_release')).includes('points')
  && !ids(visibleColumns('points,removed_in_a_release')).includes('removed_in_a_release'));
check('locked columns come back even when the cookie omits them',
  LOCKED.every((id) => ids(visibleColumns('points')).includes(id)));
check('a non-default column can be turned ON by cookie',
  ids(visibleColumns('created')).includes('created'));
check('a default column can be turned OFF by cookie',
  !ids(visibleColumns('points')).includes('status'));
check('order follows the registry, not the cookie string',
  ids(visibleColumns('activity,points')).join() === ids(visibleColumns('points,activity')).join());

console.log('\nserializeColumns');
check('round-trips a chosen set',
  serializeColumns(['points', 'created']).split(',').sort().join() === 'created,points');
check('does not store locked columns, they are implied',
  !serializeColumns(['title', 'key', 'points']).split(',').includes('title'));
check('an empty selection serialises to empty and reads back as defaults',
  serializeColumns([]) === '' && ids(visibleColumns(serializeColumns([]))).join() === DEFAULTS.join());

console.log('\nnextDir');
check('clicking a NEW column starts at its natural direction, not the old one',
  nextDir('points', 'activity', 'asc') === 'desc');
check('key starts ascending, because A to Z is what a key sort means',
  nextDir('key', 'activity', 'desc') === 'asc');
check('clicking the ACTIVE column reverses it', nextDir('points', 'points', 'desc') === 'asc');
check('and reverses back', nextDir('points', 'points', 'asc') === 'desc');

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
