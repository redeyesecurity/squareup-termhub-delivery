#!/usr/bin/env node
/**
 * Whether a merge finishes a ticket, checked deterministically (SQ-1505, #333).
 *
 * `mergeFinishes` is the one place that decides it for all three match paths
 * in webhook-receiver.ts, and it is pure, so the tickets that were closed
 * early are the fixtures: CAVER-2278 on 2026-10-21 (two tracked issues, one
 * fixed) and the two #333 cases from 2026-10-05.
 *
 *   node --experimental-strip-types scripts/merge-finishes-check.mjs
 */
import { mergeFinishes } from '../src/lib/merge-finishes.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const gh = (n) => `https://github.com/redeyesecurity/caver-go/issues/${n}`;
const issue = (n, state = 'unknown') => ({ kind: 'issue', url: gh(n), external_ref: `redeyesecurity/caver-go#${n}`, state });
const pr = (n, state = 'merged') => ({ kind: 'pr', url: `https://github.com/redeyesecurity/caver-go/pull/${n}`, external_ref: null, state });
const closes = (...ns) => ns.map((n) => ({ ref: `redeyesecurity/caver-go#${n}`, issueUrl: gh(n) }));

// --- CAVER-2278, 2026-10-21: tracks #7658 (parent) and #8591 (slice); PR 9756 fixes #8591.
let v = mergeFinishes([issue(7658), pr(7700), issue(8591), pr(9756)], closes(8591));
check('a merge that fixes one of two tracked issues does not finish the ticket', !v.finishes, JSON.stringify(v));
check('the issue it leaves open is named for the timeline', v.open.length === 1 && v.open[0] === gh(7658), JSON.stringify(v.open));

// Once the parent is closed (GitHub told SquareUP), the same merge finishes it.
v = mergeFinishes([issue(7658, 'closed'), issue(8591), pr(9756)], closes(8591));
check('the same merge finishes once the other tracked issue is already closed', v.finishes, JSON.stringify(v));

// A merge that closes BOTH tracked issues finishes.
v = mergeFinishes([issue(7658), issue(8591)], closes(7658, 8591));
check('a merge that closes every tracked issue finishes', v.finishes, JSON.stringify(v));

// --- #333 cases, 2026-10-05: CAVER-2164 tracks #7158; PR 7175 was `part of #7158`.
// No closing ref at all: the SQ-950 rule stops it before this function; here
// the empty closing set still leaves the issue open.
v = mergeFinishes([issue(7158), pr(7175)], []);
check('no closing ref leaves a tracked issue open', !v.finishes && v.open[0] === gh(7158));

// A closing ref for an unrelated issue does not finish a ticket tracking another.
v = mergeFinishes([issue(7184)], closes(9999));
check('a closing ref for an unrelated issue does not finish the ticket', !v.finishes && v.open.length === 1);

// Single tracked issue, fixed by this merge: finishes, as before SQ-1505.
v = mergeFinishes([issue(3346), pr(3350)], closes(3346));
check('fixing the one tracked issue finishes', v.finishes && v.open.length === 0);

// A key-only ticket tracks no issue: the keyword alone finishes it (SQ-950 unchanged).
v = mergeFinishes([pr(12)], []);
check('a ticket with no tracked issue finishes on the keyword alone', v.finishes);
v = mergeFinishes([], []);
check('no links at all finishes on the keyword alone', v.finishes);

// Matching is by URL or by external_ref, case-insensitive, trailing slash tolerated.
v = mergeFinishes([{ kind: 'issue', url: 'https://github.com/RedEyeSecurity/caver-go/issues/8591/', external_ref: null, state: 'open' }], closes(8591));
check('a link with no external_ref matches the closing ref by URL, case and slash tolerant', v.finishes, JSON.stringify(v));
v = mergeFinishes([{ kind: 'issue', url: 'https://forge.example/other/path', external_ref: 'redeyesecurity/caver-go#8591', state: 'open' }], closes(8591));
check('a link with an unrelated URL matches by external_ref', v.finishes, JSON.stringify(v));

// Only issue links count: a merged PR link on the ticket is not an open issue.
v = mergeFinishes([pr(1, 'open'), pr(2, 'merged')], closes(5));
check('pull-request and other links are not tracked issues', v.finishes);

if (failures) {
  console.log(`merge-finishes: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('merge-finishes: all checks passed');
