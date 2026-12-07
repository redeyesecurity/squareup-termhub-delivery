#!/usr/bin/env node
/**
 * What `GET /api/v1/logs` accepts and where one poll of it stops, checked
 * deterministically (SQ-485).
 *
 * A log tap fails in one direction only, and it is the quiet one. Nothing in
 * SquareUP looks wrong when a record is skipped: the row is in the table, every
 * page that reads the log still reads it, and the only trace is a hole in a
 * lake on another machine with nothing to compare it against. So the rules that
 * decide what a poll reads are asserted here rather than trusted.
 *
 *   - A cursor that advances past a row still being written loses it for good,
 *     because the next poll asks for `id >` the cursor and the row is behind it.
 *   - A cursor that does NOT advance when a filter matched nothing is not safe,
 *     it is a poll that re-reads a growing range forever while reporting zero.
 *   - A parameter that is coerced rather than checked turns a typo into an
 *     empty answer: `since=abc` is `NaN`, `id > NaN` is no rows, and a shipper
 *     built on that ships nothing and never errors.
 *   - A filter that is ignored for being unrecognised returns MORE than was
 *     asked for, which is the one failure a caller has no way to see.
 *
 *   node --experimental-strip-types scripts/logs-pull-check.mjs
 */
import { LEVELS } from '../src/lib/log.ts';
import {
  cursorFor,
  DEFAULT_LIMIT,
  DEFAULT_SETTLE_MS,
  levelsAtLeast,
  MAX_LIMIT,
  MAX_SETTLE_MS,
  parseLogQuery,
} from '../src/lib/logs.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const parse = (qs) => parseLogQuery(new URLSearchParams(qs));
const ok = (qs) => {
  const r = parse(qs);
  if (!r.ok) throw new Error(`expected ${qs || '(no parameters)'} to parse, got ${r.field}: ${r.expected}`);
  return r.query;
};

// --- defaults ---------------------------------------------------------------
const bare = ok('');
check('a poll with no parameters starts at the beginning',
  bare.since === 0 && bare.limit === DEFAULT_LIMIT);
check('a poll with no parameters still settles',
  bare.settleMs === DEFAULT_SETTLE_MS,
  '(the window is the default, not something a caller has to know to ask for)');
check('nothing is filtered unless it was asked for',
  bare.levels === null && bare.event === null && bare.requestId === null);

// --- numbers are checked, not coerced ---------------------------------------
check('a cursor is read as a number', ok('since=41').since === 41);
check('a cursor that is not a number is refused, not read as NaN',
  parse('since=abc').ok === false,
  '(`id > NaN` matches nothing, so the tap would report an empty log forever)');
check('a negative cursor is refused rather than silently meaning zero',
  parse('since=-1').ok === false);
check('a cursor beyond what a double counts exactly is refused',
  parse('since=9007199254740993').ok === false,
  '(a cursor that rounds is a cursor that skips)');
check('an empty parameter is the same as not sending it',
  ok('since=&limit=&level=').since === 0);

// --- limit and settle: clamped, because out of range is still an intention ---
check('a limit above the ceiling is given the ceiling', ok(`limit=${MAX_LIMIT * 5}`).limit === MAX_LIMIT);
check('a limit of zero still returns a row', ok('limit=0').limit === 1);
check('a limit that is not a number is refused', parse('limit=lots').ok === false);
check('a settle window above the ceiling is given the ceiling',
  ok('settle_ms=3600000').settleMs === MAX_SETTLE_MS,
  '(the window holds records back too, so an hour is an hour of lag)');
check('a settle window of zero is honoured, not replaced by the default',
  ok('settle_ms=0').settleMs === 0,
  '(a human reading a request that just failed is watching, not shipping)');

// --- filters: refused when unusable, never ignored ---------------------------
check('a level filter means that level and everything worse',
  levelsAtLeast('warn').join(',') === 'warn,error',
  '(nobody asking for warnings wants the errors hidden)');
check('the lowest level filters nothing out',
  levelsAtLeast('debug').length === LEVELS.length);
check('a level filter is expanded on the way in',
  ok('level=warn').levels.join(',') === 'warn,error');
check('an unrecognised level is refused, not ignored',
  parse('level=verbose').ok === false,
  '(an ignored filter returns more than was asked for, which the caller cannot see)');
check('the refusal names the field and what was expected',
  parse('level=verbose').field === 'level' && parse('level=verbose').expected.includes('warn'));

check('a request id filter is accepted in the shape the writer issues',
  ok('request_id=3f2b8c10-9d4e-4a11-8a2f-77c3d9e51b60').requestId.length === 36);
check('a request id no record could contain is refused',
  parse('request_id=nope').ok === false && parse('request_id=has%20a%20space').ok === false,
  '("that is not an id" and "no records" are different things to be told)');
check('an event name is matched exactly, not interpreted',
  ok('event=request.finished').event === 'request.finished');
check('an event name longer than a column can hold is refused',
  parse(`event=${'x'.repeat(5000)}`).ok === false);

// --- the cursor -------------------------------------------------------------
// The horizon is where the settle window stopped this poll. The rows returned
// are always at or below it, so these are the only three answers.
check('a short page moves the cursor to the horizon, not to the last row',
  cursorFor({ since: 10, horizon: 90, lastId: 55, count: 3, limit: 200 }) === 90,
  '(everything up to the horizon has been considered, so nothing is left behind)');
check('a full page moves the cursor to the last row read',
  cursorFor({ since: 10, horizon: 900, lastId: 210, count: 200, limit: 200 }) === 210,
  '(the limit cut the batch off before the horizon, so there is more below it)');
check('a poll that matched nothing still advances to the horizon',
  cursorFor({ since: 10, horizon: 90, lastId: null, count: 0, limit: 200 }) === 90,
  '(otherwise a filter that matches nothing re-scans a growing range every poll)');
check('a poll with nothing settled past the cursor leaves it where it was',
  cursorFor({ since: 90, horizon: 90, lastId: null, count: 0, limit: 200 }) === 90);
check('the cursor never moves backwards',
  cursorFor({ since: 500, horizon: 90, lastId: null, count: 0, limit: 200 }) === 500,
  '(rows deleted under the reader must not re-ship what has already gone)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall log pull checks passed');
process.exit(failures ? 1 : 0);
