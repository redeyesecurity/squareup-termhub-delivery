#!/usr/bin/env node
/**
 * Pin `toDateInputValue` (SQ-884, #290) two ways: the helper's own behaviour,
 * and that every `<input type="date">` in the app actually uses it.
 *
 * The bug: node-postgres parses a `date` column into a JS `Date`, not a string,
 * so `defaultValue={issue.due_date}` handed React a `Date`. React falls back to
 * `String(date)` (`Date.prototype.toString()`) to set the DOM property, which is
 * nothing like the `yyyy-MM-dd` the input requires, so it logged "The specified
 * value ... does not conform to the required format, "yyyy-MM-dd"" twice per
 * `/t/<key>` load and rendered the box blank.
 *
 * The helper fixes the value; this check is what stops the next date input from
 * being wired the same wrong way, since nothing else here would catch it (a
 * blank date box and a console warning are both silent to CI).
 *
 * Offline: reads files, needs no database and no running instance.
 *
 *   node --experimental-strip-types scripts/date-input-check.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { toDateInputValue } from '../src/lib/date-input.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// --- the helper itself ------------------------------------------------------

check('a plain yyyy-MM-dd string passes through unchanged',
  toDateInputValue('2026-09-19') === '2026-09-19');

check('an ISO timestamp is sliced to its UTC date',
  toDateInputValue('2026-09-19T00:00:00.000Z') === '2026-09-19');

check('a late-in-the-day UTC timestamp does not roll to the next day',
  toDateInputValue('2026-09-19T23:59:59.999Z') === '2026-09-19');

check('a Date object (what pg hands back for a `date` column) reads as its UTC date',
  toDateInputValue(new Date(Date.UTC(2026, 8, 19))) === '2026-09-19');

// This is the exact defect: a Date's own toString(), the value React fell back
// to and the console warning quoted verbatim in #290/SQ-884.
check('Date#toString() itself is not mistaken for a valid date string',
  (() => {
    const s = new Date(Date.UTC(2026, 8, 19)).toString(); // "Sat Sep 19 2026 00:00:00 GMT+0000 (...)"
    const out = toDateInputValue(s);
    return out === '' || out === '2026-09-19';
  })(),
  '(Date#toString() is either rejected as invalid or read back to the right day, never a warning-format value)');

check('null is the empty string, not "null"',
  toDateInputValue(null) === '');

check('undefined is the empty string', toDateInputValue(undefined) === '');
check('empty string stays empty', toDateInputValue('') === '');
check('whitespace-only stays empty', toDateInputValue('   ') === '');
check('garbage is the empty string, not a warning-format value', toDateInputValue('not a date') === '');
check('an invalid Date is the empty string', toDateInputValue(new Date(NaN)) === '');

check('single-digit month/day still zero-pad (not "2026-9-5")',
  toDateInputValue(new Date(Date.UTC(2026, 8, 5))) === '2026-09-05');

// --- every <input type="date"> in the app goes through the helper ----------

const SRC = new URL('../src/', import.meta.url).pathname;
/** @type {string[]} */
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (/\.(tsx|ts)$/.test(name)) files.push(p);
  }
})(SRC);

const DATE_INPUT = /<input\b[^>]*\btype=(["'])date\1[^>]*>/gs;
const problems = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(DATE_INPUT)) {
    const tag = m[0];
    // A create-form input with no bound value at all (defaultValue/value) has
    // nothing for the browser to reject: it starts blank either way, so it is
    // not in scope for this defect. Only a bound value can carry a Date.
    const hasBoundValue = /\b(?:defaultValue|value)\s*=\s*\{/.test(tag);
    if (!hasBoundValue) continue;
    const usesHelper = /\btoDateInputValue\s*\(/.test(tag);
    if (!usesHelper) problems.push({ file: file.slice(SRC.length), tag: tag.replace(/\s+/g, ' ') });
  }
}

check('every bound <input type="date"> value in src/ is routed through toDateInputValue',
  problems.length === 0,
  problems.length ? `\n${problems.map((p) => `        ${p.file}: ${p.tag}`).join('\n')}` : '');

// A file that binds a date value must also import the helper it is named
// `toDateInputValue(...)` in, so a copy-pasted call name without the import
// fails at typecheck rather than here, and a file that imports it unused is
// caught by tsc/lint, not this script; this check only owns the wiring.

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
