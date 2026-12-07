#!/usr/bin/env node
/**
 * A thrown refusal must not leave the PATCH route as a 500 (#150).
 *
 * `claimOnWrite` refuses in two shapes and only one is a return value: a held
 * claim comes back as `{ok:false}`, a blocker refusal is THROWN as
 * HttpError(409, blocked_by_open_issue). The call sat outside the route's
 * try/catch, so the thrown one escaped and Next rendered 500, which made every
 * issue with an inward `blocks` link uneditable by an agent. A no-op PATCH that
 * changed nothing failed the same way.
 *
 * Static, because the behaviour needs a blocked issue and a live database to
 * exercise, and a guard that only runs when someone remembers to build that
 * fixture is a guard that stops running. This asserts the shape instead.
 */
import { readFileSync } from 'node:fs';

const ROUTE = 'src/app/api/v1/issues/[key]/route.ts';
const src = readFileSync(ROUTE, 'utf8');
const fails = [];
const ok = (m) => console.log(`  ok    ${m}`);

// SQ-1674: a status-only transition INTO a done category must skip the claim
// gate the way a transition into todo does (SQ-876). Without it a ticket with
// an inward `blocks` link answers 409 blocked_by_open_issue to its own close
// and the evidence sidecar, an agent holding no claim, cannot finish it.
const doneExempt = /shouldSkipClaim\s*=\s*targetStatus\?\.category\s*===\s*'todo'\s*\|\|\s*targetStatus\?\.category\s*===\s*'done'/.test(src);
if (doneExempt) ok('a status-only transition into a done category skips the claim gate (SQ-1674)');
else fails.push('shouldSkipClaim does not exempt a transition into a done category; a blocked ticket cannot be closed on its evidence (SQ-1674)');

// 1. The call exists at all. If it is renamed away, this file must be revisited
//    rather than silently passing on a route it no longer describes.
if (!src.includes('claimOnWrite(')) {
  fails.push(`${ROUTE} no longer calls claimOnWrite; this check needs updating`);
} else {
  ok('the route still calls claimOnWrite');
}

// 2. The call is inside a try block that maps HttpError to a response.
const call = src.indexOf('await claimOnWrite(');
const before = src.slice(0, call);
const lastTry = before.lastIndexOf('try {');
const lastCatchClose = before.lastIndexOf('}\n');
const inTry = lastTry !== -1 && lastTry > before.lastIndexOf('} catch');
if (!inTry) {
  fails.push(
    'claimOnWrite is not inside a try block. It THROWS HttpError(409) for a ' +
    'blocked issue, and outside a try that becomes a 500 (#150).');
} else {
  ok('claimOnWrite is inside a try block');
}

// 3. That try maps HttpError to fail(), rather than swallowing or rethrowing all.
const after = src.slice(call, call + 900);
if (!/catch\s*\([\s\S]{0,40}\)\s*\{[\s\S]{0,240}HttpError[\s\S]{0,160}fail\(/.test(after)) {
  fails.push(
    'the catch around claimOnWrite does not turn HttpError into fail(); a ' +
    'refusal must arrive as its own status and reason, never as a 500.');
} else {
  ok('the catch turns HttpError into a fail() response');
}

// 4. A non-HttpError must still propagate. A catch-all here would hide real
//    faults as if they were refusals, which is the opposite failure.
if (!/catch\s*\([\s\S]{0,40}\)\s*\{[\s\S]{0,400}throw e;/.test(after)) {
  fails.push('the catch around claimOnWrite swallows non-HttpError throws');
} else {
  ok('a non-HttpError still propagates');
}

console.log();
if (fails.length) {
  for (const f of fails) console.error(`  FAIL  ${f}`);
  process.exit(1);
}
console.log('blocked-patch-check: OK');
