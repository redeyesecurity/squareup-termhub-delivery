#!/usr/bin/env node
/**
 * Stale and at-risk claim detection, checked deterministically (SQ-103).
 *
 * Every failure mode here is silent. A claim held for a week by an agent that
 * no longer exists renders exactly like one somebody took ten minutes ago,
 * which is how nine OT screens sat claimed for seven days. The opposite
 * mistakes are just as quiet and worse: calling a claim abandoned while its
 * holder is mid-flight invites somebody to take work off an agent that is
 * actually doing it, and raising a claim that has already produced a pull
 * request puts one ticket in the attention list twice under two names.
 *
 *   node --experimental-strip-types scripts/claim-health-check.mjs
 */
import { STALL_AFTER_HOURS } from '../src/lib/board-hygiene.ts';
import {
  CLAIM_QUIET_AFTER_HOURS, CLAIM_STALE_AFTER_HOURS, claimAgeLabel, claimVerdict,
} from '../src/lib/claim-health.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/** A live claim on an open ticket, leased, with nothing recorded since it was taken. */
const claim = (over = {}) => {
  const base = {
    hoursHeld: 0, codeSinceClaim: false, hasLease: true, leaseExpired: false, ticketDone: false,
    ...over,
  };
  // Nothing recorded since the claim means the claim IS the last thing that
  // happened, so the two ages are the same unless a case says otherwise.
  return { hoursSinceProgress: base.hoursHeld, ...base };
};

// --- the case that prompted this -------------------------------------------
const abandoned = claimVerdict(claim({ hoursHeld: 24 * 7, hasLease: false }));
check('a week-old claim with nothing linked is stale',
  abandoned.kind === 'stale_claim',
  '(the 9 OT screens, claimed 7 days by an agent that no longer existed)');

check('the detail states the age and what is missing, not a status',
  abandoned.kind === 'stale_claim' && /7d/.test(abandoned.detail) && /nothing linked/.test(abandoned.detail),
  `(${abandoned.detail})`);

check('a claim with no lease says so, because it is the one that cannot self-correct',
  abandoned.kind === 'stale_claim' && /no lease/.test(abandoned.detail));

check('a leased claim does not carry the no-lease note',
  !/no lease/.test(claimVerdict(claim({ hoursHeld: 24 * 7 })).detail ?? ''));

// --- a claim somebody is actually working -----------------------------------
check('a claim taken minutes ago is not raised',
  claimVerdict(claim({ hoursHeld: 0.25 })).kind === 'none',
  '(an agent that has just started owes nothing yet)');

check('a long claim that moved inside the quiet window is not raised',
  claimVerdict({ ...claim({ hoursHeld: 24 * 7 }), hoursSinceProgress: 0.5 }).kind === 'none',
  '(a holder who commented half an hour ago is plainly still there)');

check('progress older than the quiet window does not save a week-old claim',
  claimVerdict({ ...claim({ hoursHeld: 24 * 7 }), hoursSinceProgress: 30 }).kind === 'stale_claim');

// --- the two bands ----------------------------------------------------------
const atRisk = claimVerdict(claim({ hoursHeld: 5 }));
check('quiet past the threshold but younger than a day is at_risk, not stale',
  atRisk.kind === 'at_risk_claim', `(${atRisk.detail})`);

check('at_risk reads as a warning about age, not a verdict about the work',
  atRisk.kind === 'at_risk_claim' && /5h/.test(atRisk.detail) && !/nothing linked/.test(atRisk.detail),
  `(${atRisk.detail})`);

check('the quiet threshold is a boundary, not an approximation',
  claimVerdict(claim({ hoursHeld: CLAIM_QUIET_AFTER_HOURS - 0.01 })).kind === 'none'
  && claimVerdict(claim({ hoursHeld: CLAIM_QUIET_AFTER_HOURS })).kind === 'at_risk_claim');

check('the stale threshold is a boundary too',
  claimVerdict(claim({ hoursHeld: CLAIM_STALE_AFTER_HOURS - 0.01 })).kind === 'at_risk_claim'
  && claimVerdict(claim({ hoursHeld: CLAIM_STALE_AFTER_HOURS })).kind === 'stale_claim');

check('the quiet threshold is the same number a stalled pull request uses',
  CLAIM_QUIET_AFTER_HOURS === STALL_AFTER_HOURS,
  '(a stalled claim and a stalled PR must mean one thing to a reader, not two)');

// --- work that is under way is somebody else's report ------------------------
check('a claim that produced a pull request is not an abandoned lane',
  claimVerdict(claim({ hoursHeld: 24 * 7, codeSinceClaim: true })).kind === 'none',
  '(whether that PR is sitting is board-hygiene.ts, and saying both double-counts it)');

check('code linked BEFORE the claim does not count as this claim producing anything',
  claimVerdict(claim({ hoursHeld: 24 * 3 })).kind === 'stale_claim',
  '(a reviewer holding a ticket to read a pull request they did not open has produced nothing yet)');

// --- the lease the holder asked for -----------------------------------------
const expired = claimVerdict(claim({ hoursHeld: 3, leaseExpired: true }));
check('an expired lease is reported distinctly, not as merely quiet',
  expired.kind === 'expired_lease', `(${expired.detail})`);

check('an expired lease outranks everything else, including recent progress',
  claimVerdict({ ...claim({ hoursHeld: 99, leaseExpired: true, codeSinceClaim: true }), hoursSinceProgress: 0 })
    .kind === 'expired_lease',
  '(the holder declared a window and it closed; the next claim wins)');

check('a finished ticket is never raised',
  claimVerdict(claim({ hoursHeld: 24 * 30, ticketDone: true, leaseExpired: true })).kind === 'none',
  '(a claim left on landed work is untidy, not a stalled lane)');

// --- the age label ----------------------------------------------------------
check('under an hour reads as minutes', claimAgeLabel(0.75) === '45m');
check('under two days reads as hours', claimAgeLabel(26) === '26h');
check('two days and over reads as days', claimAgeLabel(24 * 7) === '7d');
check('a negative age does not produce nonsense', claimAgeLabel(-5) === '0m');
check('the label matches squareup.age_label at the day boundary',
  claimAgeLabel(47.9) === '47h' && claimAgeLabel(48) === '2d',
  '(db/006 switches at 60 * 48 minutes)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
