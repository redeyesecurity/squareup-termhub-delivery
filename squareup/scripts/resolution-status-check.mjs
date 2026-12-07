#!/usr/bin/env node
/**
 * Pure checks for the resolution/status rule (SQ-1338). No database.
 *
 *   node --experimental-strip-types scripts/resolution-status-check.mjs
 */
import { isNotDelivered, normaliseResolution, resolutionMismatch } from '../src/lib/resolution-status.ts';

let failed = 0;
const ok = (cond, msg) => { if (!cond) { failed++; console.error(`FAIL: ${msg}`); } };

const DONE = { name: 'Done', category: 'done' };
const CLOSED = { name: 'Closed', category: 'done' };
const OPEN = { name: 'Open', category: 'todo' };
const CAVER = [OPEN, { name: 'In Progress', category: 'in_progress' }, DONE, CLOSED];

// The case Matt saw: CAVER-742, resolution duplicate, status Done.
const m = resolutionMismatch(DONE, 'duplicate', CAVER);
ok(m && m.code === 'resolution_status_mismatch' && m.expected === 'Closed', `duplicate into Done is refused and names Closed, got ${JSON.stringify(m)}`);
ok(m && /Closed/.test(m.message) && /Nothing was changed/.test(m.message), 'the message names the right status and says nothing changed');

// Every spelling in use on the boards today.
for (const r of ['Duplicate', 'duplicate', 'Moved', 'wont_do', "Won't do", 'invalid', 'Decided', 'Obsolete', 'Parked', 'Paused', 'not_needed', 'superseded']) {
  ok(isNotDelivered(r), `${JSON.stringify(r)} is a set-aside resolution`);
  ok(resolutionMismatch(DONE, r, CAVER) !== null, `${JSON.stringify(r)} into Done is refused`);
}
ok(normaliseResolution("Won't do") === 'wont_do', `normalise drops the apostrophe: ${normaliseResolution("Won't do")}`);

// What must stay allowed.
ok(resolutionMismatch(CLOSED, 'duplicate', CAVER) === null, 'duplicate into Closed is the right pair');
for (const r of ['Done', 'done', 'Fixed', 'shipped', null, undefined, '']) {
  ok(resolutionMismatch(DONE, r, CAVER) === null, `${JSON.stringify(r)} into Done is fine`);
}
ok(resolutionMismatch(OPEN, 'duplicate', CAVER) === null, 'a set-aside resolution on a live status is not this rule');
ok(resolutionMismatch(CLOSED, 'Fixed', CAVER) === null, 'a delivered resolution into Closed is not refused (one direction only)');

// A status named Cancelled is set aside too (#318, CAVER-929): Matt closed a
// ticket he stopped on purpose and wanted it to read Cancelled.
{
  const CANCELLED = { name: 'Cancelled', category: 'done' };
  const withCancelled = [...CAVER, CANCELLED];
  ok(resolutionMismatch(CANCELLED, 'cancelled', withCancelled) === null, 'cancelled into Cancelled is the right pair');
  ok(resolutionMismatch({ name: 'Canceled', category: 'done' }, 'wont_do', [...CAVER, { name: 'Canceled', category: 'done' }]) === null, 'the US spelling is set aside too');
  const m2 = resolutionMismatch(DONE, 'cancelled', withCancelled);
  ok(m2 !== null && m2.expected === 'Closed', 'cancelled into Done is still refused, and Closed is still the one suggested');
}

// A project whose only done-category status is Done has nowhere else to put it.
ok(resolutionMismatch(DONE, 'duplicate', [OPEN, DONE]) === null, 'no alternative done status means no refusal');
// No Closed, but another done status: it is named instead.
const alt = resolutionMismatch(DONE, 'duplicate', [OPEN, DONE, { name: 'Archived', category: 'done' }]);
ok(alt && alt.expected === 'Archived', `without Closed the other done status is named, got ${JSON.stringify(alt)}`);

if (failed) { console.error(`resolution-status-check: ${failed} failed`); process.exit(1); }
console.log('resolution-status-check OK');
