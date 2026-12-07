#!/usr/bin/env node
/**
 * What the Claim button says when a claim does not go through (SQ-77).
 *
 * Every failure mode here is a silent one, which is why it is asserted rather
 * than eyeballed. The bug this closes produced no error, no log line and no
 * visual change: the page reloaded and the ticket was still unclaimed, so a
 * refusal the server had made deliberately was indistinguishable from a button
 * that did nothing. Nothing in a typecheck or a build catches a message that is
 * never shown, and nothing catches one that is shown but says the wrong thing
 * about whether waiting will help.
 *
 *   node --experimental-strip-types scripts/claim-feedback-check.mjs
 */
import { claimFeedback, leasePhrase } from '../src/lib/claim-feedback.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const NOW = new Date('2026-08-28T12:00:00.000Z');
const at = (mins) => new Date(NOW.getTime() + mins * 60000).toISOString();

// --- the only silent outcome is the one that worked ------------------------
check('winning the claim says nothing',
  claimFeedback('SQ-77', { kind: 'won' }, NOW) === null,
  '(the ticket page already shows the new holder)');

// --- losing the race ------------------------------------------------------
const lostLeased = claimFeedback('SQ-77', {
  kind: 'lost', holder: { handle: 'worker-05', claim_at: at(-5), claim_expires_at: at(240) },
}, NOW);
check('a lost race names the holder',
  typeof lostLeased === 'string' && lostLeased.includes('worker-05'),
  '(this is the whole ticket: the human was told nothing)');
check('a lost race names the ticket it was about',
  typeof lostLeased === 'string' && lostLeased.includes('SQ-77'));
check('a lease that has not run out says when the ticket frees up',
  typeof lostLeased === 'string' && lostLeased.includes('in about 4 hours'),
  '(so waiting is a decision, not a guess)');

const lostUnleased = claimFeedback('SQ-77', {
  kind: 'lost', holder: { handle: 'ardent_47', claim_at: at(-90), claim_expires_at: null },
}, NOW);
check('no lease says the ticket does NOT free itself',
  typeof lostUnleased === 'string' && /release|admin/.test(lostUnleased),
  '(waiting for a lease that does not exist is the wrong move)');
check('no lease does not invent an expiry',
  typeof lostUnleased === 'string' && !lostUnleased.includes('runs out'));

const lostExpired = claimFeedback('SQ-77', {
  kind: 'lost', holder: { handle: 'stale_11', claim_at: at(-600), claim_expires_at: at(-30) },
}, NOW);
check('an expired lease tells the reader to press Claim again',
  typeof lostExpired === 'string' && /again/.test(lostExpired),
  '(expiry stops the claim defending the ticket, so the next claim wins)');

check('a holder with no handle still produces a sentence',
  typeof claimFeedback('SQ-77', { kind: 'lost', holder: null }, NOW) === 'string');
check('a holder known only by display name is named by it',
  String(claimFeedback('SQ-77', { kind: 'lost', holder: { handle: null, display_name: 'Matt' } }, NOW)).includes('Matt'));

// --- refusals the compare-and-set never saw --------------------------------
const offSprint = claimFeedback('SQ-77', {
  kind: 'refused', code: 'not_in_active_sprint', message: 'send {"override_sprint": true, "reason": "..."}',
}, NOW);
check('an off-sprint refusal is explained, not discarded',
  typeof offSprint === 'string' && offSprint.includes('active sprint'),
  '(it used to be swallowed by .catch(() => null))');
check('the off-sprint refusal does not tell a human to send JSON',
  typeof offSprint === 'string' && !offSprint.includes('override_sprint'),
  '(the API wording is for API callers)');

check('a missing reason for an override is explained',
  String(claimFeedback('SQ-77', { kind: 'refused', code: 'override_needs_reason' }, NOW)).includes('reason'));

check('a claim on an issue that is gone says so',
  String(claimFeedback('SQ-77', { kind: 'refused', code: 'issue_not_found' }, NOW)).includes('no issue SQ-77'));

// --- the case that put the bug back ---------------------------------------
const unknown = claimFeedback('SQ-77', { kind: 'refused', code: 'some_future_code', message: 'Nope.' }, NOW);
check('an unrecognised refusal code still says something',
  typeof unknown === 'string' && unknown.length > 0,
  '(falling through to silence here is the original bug)');
check('an unrecognised refusal passes the server message through',
  typeof unknown === 'string' && unknown.includes('Nope.'));
check('an unrecognised refusal with no message quotes the code',
  String(claimFeedback('SQ-77', { kind: 'refused', code: 'some_future_code' }, NOW)).includes('some_future_code'));

// --- no outcome but the win is silent -------------------------------------
const everyOutcome = [
  { kind: 'lost', holder: { handle: 'x' } },
  { kind: 'refused', code: 'not_in_active_sprint' },
  { kind: 'refused', code: 'override_needs_reason' },
  { kind: 'refused', code: 'issue_not_found' },
  { kind: 'refused', code: 'anything_at_all' },
];
check('every non-winning outcome produces a non-empty sentence',
  everyOutcome.every((a) => (claimFeedback('SQ-77', a, NOW) ?? '').trim().length > 0));

// --- the lease phrase itself ----------------------------------------------
check('no expiry has no phrase', leasePhrase(null, NOW) === null);
check('an unparseable expiry has no phrase', leasePhrase('not a date', NOW) === null,
  '(a message reading "in NaN hours" is worse than none)');
check('a lease in the past reads as expired', leasePhrase(at(-1), NOW) === 'expired');
check('a lease expiring exactly now reads as expired', leasePhrase(at(0), NOW) === 'expired');
check('minutes are singular at one', leasePhrase(at(1), NOW) === 'in 1 minute');
check('under an hour is counted in minutes', leasePhrase(at(45), NOW) === 'in 45 minutes');
check('an hour is singular', leasePhrase(at(60), NOW) === 'in about 1 hour');
check('under a day is counted in hours', leasePhrase(at(23 * 60), NOW) === 'in about 23 hours');
check('a day or more is counted in days', leasePhrase(at(48 * 60), NOW) === 'in about 2 days');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
