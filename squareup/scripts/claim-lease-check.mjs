#!/usr/bin/env node
/**
 * Claim leases, checked deterministically (SQ-348).
 *
 * The rules this asserts are the ones a crashed agent exercises, which is to
 * say nobody ever runs them on purpose. A lease that never expires and a reaper
 * that frees a live agent's work are both silent: the first looks like a busy
 * board, the second looks like a race. So the decisions are pure functions in
 * src/lib/claim-lease.ts and every branch is asserted here, with no database.
 *
 *   node --experimental-strip-types scripts/claim-lease-check.mjs
 */
import {
  LEASE_CAP_MINUTES, OFFLINE_AFTER_MINUTES,
  claimDisplacement, commentRenewsClaim, effectiveLeaseMinutes, leaseWasCapped, reapDecision,
} from '../src/lib/claim-lease.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const NOW = new Date('2026-08-28T18:00:00Z');
const minsAgo = (m) => new Date(NOW.getTime() - m * 60_000).toISOString();
const minsAhead = (m) => new Date(NOW.getTime() + m * 60_000).toISOString();

// --- the cap ---------------------------------------------------------------
// The rule SQ-348 states is FOUR HOURS, so that is what is asserted. Comparing
// the function's answer to the constant it returns would pass for any value of
// the constant, which is no test of the rule at all: it detects change, never
// wrongness. The cap moves only when someone means to move it.
check('the cap is four hours', LEASE_CAP_MINUTES === 240, `(is ${LEASE_CAP_MINUTES}m)`);
check('the offline window is thirty minutes', OFFLINE_AFTER_MINUTES === 30, `(is ${OFFLINE_AFTER_MINUTES}m)`);
check('a lease of exactly four hours is honoured whole', effectiveLeaseMinutes(240) === 240);
check('one minute over four hours is shortened to four', effectiveLeaseMinutes(241) === 240);
check('no lease asked for is the cap, not forever',
  effectiveLeaseMinutes(undefined) === LEASE_CAP_MINUTES && effectiveLeaseMinutes(null) === LEASE_CAP_MINUTES,
  'this is the whole defect: null used to mean never expires');
check('a lease under the cap is honoured as asked', effectiveLeaseMinutes(30) === 30);
check('a lease over the cap is shortened, not refused', effectiveLeaseMinutes(10_000) === LEASE_CAP_MINUTES);
check('a nonsense lease falls back to the cap',
  effectiveLeaseMinutes(0) === LEASE_CAP_MINUTES && effectiveLeaseMinutes(-5) === LEASE_CAP_MINUTES
  && effectiveLeaseMinutes(Number.NaN) === LEASE_CAP_MINUTES);
check('the caller can tell it was shortened',
  leaseWasCapped(10_000) === true && leaseWasCapped(30) === false && leaseWasCapped(undefined) === false);

// --- the reaper ------------------------------------------------------------
const held = (over) => ({ claimActorId: 'a1', claimExpiresAt: minsAhead(60), holderLastSeenAt: minsAgo(over) });

check('an unclaimed ticket is never reaped',
  reapDecision({ claimActorId: null, claimExpiresAt: minsAgo(999), holderLastSeenAt: minsAgo(999) }, NOW).reap === false);
check('a live lease with a live holder is left alone',
  reapDecision(held(1), NOW).reap === false);
check('an expired lease is reaped and says so',
  (() => { const d = reapDecision({ claimActorId: 'a1', claimExpiresAt: minsAgo(1), holderLastSeenAt: minsAgo(0) }, NOW);
           return d.reap && d.reason === 'lease_expired'; })());
check('an offline holder is reaped even with a live lease',
  (() => { const d = reapDecision(held(OFFLINE_AFTER_MINUTES + 1), NOW);
           return d.reap && d.reason === 'holder_offline'; })());
check('a holder seen just inside the window keeps the ticket',
  reapDecision(held(OFFLINE_AFTER_MINUTES - 1), NOW).reap === false,
  'the cost of being wrong here is taking work off a live agent');

// FAIL CLOSED. "We cannot tell" must not read as "they are gone".
check('an unreadable last_seen_at does NOT free the claim',
  reapDecision({ claimActorId: 'a1', claimExpiresAt: minsAhead(60), holderLastSeenAt: null }, NOW).reap === false
  && reapDecision({ claimActorId: 'a1', claimExpiresAt: minsAhead(60), holderLastSeenAt: 'not-a-date' }, NOW).reap === false,
  'one bad column must not free every claim on the board');
check('an unreadable expiry does not free the claim either',
  reapDecision({ claimActorId: 'a1', claimExpiresAt: 'not-a-date', holderLastSeenAt: minsAgo(1) }, NOW).reap === false);

// --- displacement (#312) ---------------------------------------------------
// A claim that wins over another holder must say whom it took the ticket from
// and why. The CAVER-908 case: worker-20 last seen 30m43s before worker-06's
// claim, on a 240-minute lease that had hours left.
check('no holder is no displacement',
  claimDisplacement({ claimActorId: null, claimExpiresAt: null, holderLastSeenAt: null }, 'a2', NOW) === null);
check('the holder re-claiming its own ticket is not a displacement',
  claimDisplacement({ claimActorId: 'a1', claimExpiresAt: minsAgo(5), holderLastSeenAt: minsAgo(60) }, 'a1', NOW) === null);
check('the #312 shape: live lease, quiet holder, is recorded as holder_offline and names the holder',
  (() => { const d = claimDisplacement({ claimActorId: 'w20', claimExpiresAt: minsAhead(200), holderLastSeenAt: minsAgo(31), holderHandle: 'worker-20' }, 'w06', NOW);
           return d !== null && d.reason === 'holder_offline' && d.holder === 'worker-20'; })());
check('an expired lease is recorded as lease_expired',
  claimDisplacement({ claimActorId: 'a1', claimExpiresAt: minsAgo(1), holderLastSeenAt: minsAgo(0), holderHandle: 'h' }, 'a2', NOW)?.reason === 'lease_expired');
check('a takeover the reap rules cannot explain is still recorded, never dropped',
  claimDisplacement({ claimActorId: 'a1', claimExpiresAt: minsAhead(60), holderLastSeenAt: minsAgo(1), holderHandle: 'h' }, 'a2', NOW) !== null);

// --- renewal ---------------------------------------------------------------
check('the holder renews its own lease', commentRenewsClaim('a1', 'a1') === true);
check('a watcher cannot renew someone else\'s lease', commentRenewsClaim('a1', 'a2') === false);
check('a comment on an unclaimed ticket renews nothing', commentRenewsClaim(null, 'a2') === false);

// --- the mutation the other cases cannot catch -----------------------------
// Every case above passes against a reaper that reaps NOTHING except on an
// expired lease, which would leave the offline half of SQ-348 unimplemented.
check('offline-release is genuinely independent of the lease',
  reapDecision({ claimActorId: 'a1', claimExpiresAt: minsAhead(10_000), holderLastSeenAt: minsAgo(600) }, NOW).reap === true,
  'a lease running to next week does not protect a holder that is gone');

console.log(failures ? `\n${failures} failure(s)` : '\nclaim-lease: all checks pass');
process.exit(failures ? 1 : 0);
