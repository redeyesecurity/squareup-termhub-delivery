#!/usr/bin/env node
/**
 * The issue activity window reads from the NEWEST end (redeye_squareup#186).
 *
 * `order by created_at asc limit N` is the natural way to write "the first N
 * events" and the wrong way to write "the activity"; it silently truncates a
 * busy ticket at its first days and hides every recent write, which is exactly
 * the write a person opens the endpoint to find. The symptom is a 200 with 250
 * rows, so nothing fails. Asserted from the source, like the other check scripts.
 *
 *   node scripts/activity-window-check.mjs
 */
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const src = readFileSync('src/lib/model.ts', 'utf8');
const at = src.indexOf('export async function issueActivity(');
check('issueActivity exists', at >= 0);
const body = src.slice(at, src.indexOf('\n}\n', at));
check('the inner select takes the newest rows (desc limit)', /order by e\.created_at desc limit \$2/.test(body));
check('the outer select hands them back oldest-first for the timeline', /\)\s*newest\s+order by created_at asc/.test(body));
check('it no longer limits on the ascending order (the #186 shape)', !/created_at asc limit/.test(body));

console.log(failures ? `\n${failures} check(s) FAILED` : '\nactivity window check passed');
process.exit(failures ? 1 : 0);
