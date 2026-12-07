#!/usr/bin/env node
/**
 * Merge-ready and left-behind detection, checked deterministically (#110).
 *
 * Every failure mode here is silent. A pull request that is green, mergeable
 * and untouched since yesterday renders exactly like one somebody is reading
 * right now, which is how four of them sat unmerged for a day while the board
 * reported 42 percent. The opposite mistake is worse: reporting a conflicting
 * pull request as merge-ready sends a reviewer to a change that cannot land,
 * and reading one merged link as "the ticket is done" closes work that is still
 * open. None of these raise an error anywhere, so all of them are asserted.
 *
 *   node --experimental-strip-types scripts/board-hygiene-check.mjs
 */
import { HEALTHY_CLAIM_ANSWERS, STALL_AFTER_HOURS, idleLabel, prVerdict, withoutHealthyClaimed } from '../src/lib/board-hygiene.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** An open pull request on an unfinished ticket, green, with the given idle age. */
const open = (over) => ({
  link: 'open', ticketDone: false, mergeable: true, checks: 'passing',
  hoursIdle: 0, hasOtherOpenPr: false, ...over,
});

// --- the case that cost a day ---------------------------------------------
const stalled = prVerdict(open({ hoursIdle: 26 }));
check('green, mergeable and idle past the threshold is merge_ready',
  stalled.kind === 'merge_ready',
  '(this is #64, #78, #82 and #109 on 2026-08-28)');

check('the detail states the fact and the age, not a status',
  stalled.kind === 'merge_ready' && /green and mergeable/.test(stalled.detail) && /26 hours/.test(stalled.detail),
  `(${stalled.detail})`);

check('proved-green is reported as verified',
  stalled.kind === 'merge_ready' && stalled.verified === true);

check('green and mergeable but only just pushed is NOT raised',
  prVerdict(open({ hoursIdle: 1 })).kind === 'none',
  '(an ordinary review in progress must not trigger it)');

check('the threshold is a boundary, not an approximation',
  prVerdict(open({ hoursIdle: STALL_AFTER_HOURS - 0.01 })).kind === 'none'
  && prVerdict(open({ hoursIdle: STALL_AFTER_HOURS })).kind === 'merge_ready');

// --- states that are somebody else's move ----------------------------------
check('a failing check is not a stall',
  prVerdict(open({ checks: 'failing', hoursIdle: 99 })).kind === 'none',
  '(the author owes work; the gate stages already say so)');

check('a check still running is not a stall',
  prVerdict(open({ checks: 'pending', hoursIdle: 99 })).kind === 'none');

const conflicting = prVerdict(open({ mergeable: false, hoursIdle: 99 }));
check('a CONFLICTING pull request is reported distinctly, not as merge-ready',
  conflicting.kind === 'conflicting',
  '(this is #61, the one of the five that genuinely could not merge)');

check('conflicting says what to do about it',
  conflicting.kind === 'conflicting' && /rebase/.test(conflicting.detail));

check('conflicting outranks idleness, so a stale conflict is never called ready',
  prVerdict(open({ mergeable: false, checks: 'passing', hoursIdle: 500 })).kind === 'conflicting');

// --- unknown is not the same as green --------------------------------------
const unverified = prVerdict(open({ checks: 'unknown', hoursIdle: 26 }));
check('an open pull request with NO check history is still raised',
  unverified.kind === 'merge_ready',
  '(redeye_squareup has check events on 7 of 101 links)');

check('but it is not claimed to be green',
  unverified.kind === 'merge_ready' && unverified.verified === false
  && !/green/.test(unverified.detail),
  `(${unverified.detail})`);

// --- the ticket left behind by a merge -------------------------------------
check('a merged pull request on an unfinished ticket is reported',
  prVerdict(open({ link: 'merged', hoursIdle: 0 })).kind === 'merged_not_done',
  '(this is SQ-89: merged on 08-27, still In Review on 08-28)');

check('a merged pull request on a finished ticket says nothing',
  prVerdict(open({ link: 'merged', ticketDone: true })).kind === 'none');

check('a merged link does NOT close a ticket that still has another PR open',
  prVerdict(open({ link: 'merged', hasOtherOpenPr: true })).kind === 'none',
  '(SQ-232 carries merged links to #78 and #82, neither of which implements it)');

check('being left behind is reported regardless of age',
  prVerdict(open({ link: 'merged', hoursIdle: 0 })).kind === 'merged_not_done',
  '(wrong now, not merely idle)');

// --- states that mean nothing ----------------------------------------------
check('a closed, unmerged pull request says nothing about the ticket',
  prVerdict(open({ link: 'closed', hoursIdle: 999 })).kind === 'none');

check('an unknown link state says nothing',
  prVerdict(open({ link: 'unknown', hoursIdle: 999 })).kind === 'none');

check('a finished ticket is never raised',
  prVerdict(open({ ticketDone: true, hoursIdle: 999 })).kind === 'none');

check('unknown mergeability is not read as conflicting',
  prVerdict(open({ mergeable: null, hoursIdle: 26 })).kind === 'merge_ready',
  '(GitHub computes mergeability late; null is common)');

// --- the age label ---------------------------------------------------------
check('hours below two days read as hours', idleLabel(26) === '26 hours');
check('one hour is singular', idleLabel(1) === '1 hour');
check('two days and over read as days', idleLabel(50) === '2 days');
check('a negative age does not produce nonsense', idleLabel(-5) === '0 hours');

// --- a healthy claim is being worked (#316) --------------------------------
// Matt: "it would not need my attention if it's claimed, being worked on,
// healthy, not stale". The four tickets claimed within the hour on 2026-09-30
// were exactly this shape.
{
  const rows = [
    { key: 'CAVER-896', reason: 'merged_not_done' },
    { key: 'CAVER-896', reason: 'awaiting_human' },
    { key: 'CAVER-898', reason: 'conflicting' },
    { key: 'CAVER-898', reason: 'merge_ready' },
    { key: 'CAVER-898', reason: 'overdue' },
    { key: 'CAVER-54', reason: 'merged_not_done' },
    { key: 'CAVER-54', reason: 'expired_lease' },
    { key: 'CC-69', reason: 'stale_claim' },
    { key: 'CC-69', reason: 'answered_needs_handback' },
  ];
  const healthy = new Set(['CAVER-896', 'CAVER-898', 'CC-69']);
  const kept = withoutHealthyClaimed(rows, healthy).map((r) => `${r.key}:${r.reason}`);

  check('a healthy claim drops a merged-not-done row',
    !kept.includes('CAVER-896:merged_not_done'));
  check('a healthy claim drops conflicting, merge-ready and overdue rows',
    !kept.includes('CAVER-898:conflicting') && !kept.includes('CAVER-898:merge_ready')
      && !kept.includes('CAVER-898:overdue'));
  check('a question asked of a person survives a healthy claim',
    kept.includes('CAVER-896:awaiting_human') && kept.includes('CC-69:answered_needs_handback'),
    '(a claim does not answer a question somebody asked out loud)');
  check('a claim verdict row is never dropped',
    kept.includes('CC-69:stale_claim'),
    '(an unhealthy claim is what this list is for)');
  check('a ticket not known to be healthy keeps every row',
    kept.includes('CAVER-54:merged_not_done') && kept.includes('CAVER-54:expired_lease'));
  check('exactly the four bookkeeping reasons are answerable by a claim',
    [...HEALTHY_CLAIM_ANSWERS].sort().join(',') === 'conflicting,merge_ready,merged_not_done,overdue');
  check('an empty healthy set changes nothing',
    withoutHealthyClaimed(rows, new Set()).length === rows.length);
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
