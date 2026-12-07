#!/usr/bin/env node
/**
 * Pure checks for the /epics filter bar (SQ-1337, #304). No database.
 *
 *   node --experimental-strip-types scripts/epic-filter-check.mjs
 */
import { applyEpicFilter, epicQuery, hasNoChildren, parseEpicFilter, sortEpics } from '../src/lib/epic-filter.ts';

let failed = 0;
const ok = (cond, msg) => { if (!cond) { failed++; console.error(`FAIL: ${msg}`); } };

const E = (key, project_key, status_category, total, done, points, due_date) => ({ key, project_key, status_category, total, done, points, due_date });
const rows = [
  E('CAVER-1', 'CAVER', 'in_progress', 10, 4, '21.0', '2026-10-04'),
  E('CAVER-2', 'CAVER', 'done', 5, 5, '8.0', null),
  E('SQ-1', 'SQ', 'todo', 0, 0, null, '2026-09-30'),
  E('SQ-2', 'SQ', 'in_progress', 4, 1, '13.0', null),
  E('BIDS-1', 'BIDS', 'todo', 3, 0, '5.0', '2026-12-01'),
];

// Parsing: unknown values fall back, never throw; project is upper-cased.
const d = parseEpicFilter(undefined);
ok(d.status === 'all' && d.project === null && d.sort === 'default', `empty params are the defaults, got ${JSON.stringify(d)}`);
const junk = parseEpicFilter({ status: 'weird', sort: 'nope', project: ' caver ' });
ok(junk.status === 'all' && junk.sort === 'default' && junk.project === 'CAVER', `junk falls back, project upper-cased, got ${JSON.stringify(junk)}`);

// Status filters.
const keys = (f) => applyEpicFilter(rows, parseEpicFilter(f)).map((e) => e.key).join(',');
ok(keys({}) === 'CAVER-1,CAVER-2,SQ-1,SQ-2,BIDS-1', `all keeps the query order, got ${keys({})}`);
ok(keys({ status: 'open' }) === 'CAVER-1,SQ-1,SQ-2,BIDS-1', `open hides done, got ${keys({ status: 'open' })}`);
ok(keys({ status: 'in_progress' }) === 'CAVER-1,SQ-2', `in_progress only, got ${keys({ status: 'in_progress' })}`);
ok(keys({ status: 'done' }) === 'CAVER-2', `done only, got ${keys({ status: 'done' })}`);
ok(keys({ project: 'sq' }) === 'SQ-1,SQ-2', `project filter is case-insensitive, got ${keys({ project: 'sq' })}`);
ok(keys({ project: 'CAVER', status: 'open' }) === 'CAVER-1', `filters combine, got ${keys({ project: 'CAVER', status: 'open' })}`);

// Sorts.
ok(keys({ sort: 'progress' }) === 'BIDS-1,SQ-1,SQ-2,CAVER-1,CAVER-2', `progress: least finished first, a real 0-of-3 ahead of an empty epic, got ${keys({ sort: 'progress' })}`);
ok(keys({ sort: 'points' }) === 'CAVER-1,SQ-2,CAVER-2,BIDS-1,SQ-1', `points: biggest first, string points summed not glued, got ${keys({ sort: 'points' })}`);
ok(keys({ sort: 'due' }) === 'SQ-1,CAVER-1,BIDS-1,CAVER-2,SQ-2', `due: soonest first, undated last, got ${keys({ sort: 'due' })}`);
ok(sortEpics(rows, 'default').map((e) => e.key).join(',') === rows.map((e) => e.key).join(','), 'default sort is a stable no-op');
ok(sortEpics(rows, 'due') !== rows, 'sort never mutates the input array');

// The no-children flag.
ok(hasNoChildren(rows[2]) && !hasNoChildren(rows[0]), 'an epic with total 0 is flagged, others are not');

// Links keep the other parameters and omit defaults.
const f = parseEpicFilter({ status: 'open', project: 'CAVER', sort: 'progress' });
ok(epicQuery(f, { sort: 'default' }) === '/epics?status=open&project=CAVER', `changing sort keeps status and project, drops the default, got ${epicQuery(f, { sort: 'default' })}`);
ok(epicQuery(f, { status: 'all', project: null, sort: 'default' }) === '/epics', 'all defaults is the bare path');
ok(epicQuery(f, { project: 'SQ' }) === '/epics?status=open&project=SQ&sort=progress', `project swap keeps the rest, got ${epicQuery(f, { project: 'SQ' })}`);

if (failed) { console.error(`epic-filter-check: ${failed} failed`); process.exit(1); }
console.log('epic-filter-check OK');
