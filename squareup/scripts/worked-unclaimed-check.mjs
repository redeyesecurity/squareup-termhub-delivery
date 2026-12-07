#!/usr/bin/env node
/**
 * "Worked but unclaimed", decided deterministically (SQ-1429, #74).
 *
 *   node --experimental-strip-types scripts/worked-unclaimed-check.mjs
 */
import { WORKED_WINDOW_HOURS, WORK_EVENT_KINDS, workedUnclaimedVerdict } from '../src/lib/worked-unclaimed.ts';
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const f = (over) => ({ done: false, claimed: false, lastActivityHours: 0.5, lastActor: 'copper_15', lastKind: 'issue.commented', ...over });
// SQ-237's signature: an agent commented and opened a PR, nobody holds it.
let v = workedUnclaimedVerdict(f());
check('an unclaimed open ticket with a fresh agent comment is flagged', v.flag, v.detail);
check('the detail names the actor and the age', /a comment by copper_15 under an hour ago, nobody holds it/.test(v.detail), v.detail);
v = workedUnclaimedVerdict(f({ lastActor: null, lastKind: 'vcs.mentioned', lastActivityHours: 2.4 }));
check('pull-request activity through the webhook counts, attributed to the pull request', v.flag && /pull request activity by a pull request 2h ago/.test(v.detail), v.detail);
check('a claimed ticket is not flagged', !workedUnclaimedVerdict(f({ claimed: true })).flag);
check('a done ticket is not flagged', !workedUnclaimedVerdict(f({ done: true })).flag);
check('activity older than the window is not flagged', !workedUnclaimedVerdict(f({ lastActivityHours: WORKED_WINDOW_HOURS + 0.1 })).flag);
check('activity at the window edge is flagged', workedUnclaimedVerdict(f({ lastActivityHours: WORKED_WINDOW_HOURS })).flag);
check('no activity at all is not flagged', !workedUnclaimedVerdict(f({ lastActivityHours: null, lastActor: null, lastKind: null })).flag);
check('a custom window applies', workedUnclaimedVerdict(f({ lastActivityHours: 10 }), 12).flag && !workedUnclaimedVerdict(f({ lastActivityHours: 10 }), 8).flag);
check('the work kinds are comments, code links and vcs activity, never claims or transitions',
  WORK_EVENT_KINDS.includes('issue.commented') && WORK_EVENT_KINDS.includes('vcs.mentioned') && !WORK_EVENT_KINDS.includes('issue.claimed') && !WORK_EVENT_KINDS.includes('issue.transitioned'));
if (failures) { console.log(`worked-unclaimed: ${failures} check(s) failed`); process.exit(1); }
console.log('worked-unclaimed: all checks passed');
