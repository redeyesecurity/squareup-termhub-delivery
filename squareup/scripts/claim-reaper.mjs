#!/usr/bin/env node
/**
 * Take back claims nobody is holding any more (SQ-348).
 *
 * The claim is an atomic compare-and-set, which is the right primitive and only
 * half a lock: nothing ever released one. A lease with no `lease_minutes` meant
 * FOREVER, and even an expired lease was honoured only at the moment another
 * agent happened to try that same ticket. Measured on this instance 2026-08-28,
 * CAVER-66 was still listed as held twenty-two hours after its lease ran out.
 *
 * Two rules, both stated rather than guessed, both living in
 * src/lib/claim-lease.ts and asserted without a database by
 * scripts/claim-lease-check.mjs:
 *
 *   lease_expired   the lease ran out
 *   holder_offline  actors.last_seen_at is older than the offline window
 *
 * Fails closed: a holder whose last_seen_at is null is never reaped. "We cannot
 * tell" must not read as "they are gone", or one bad column frees every claim
 * on the board at once.
 *
 * Idempotent and safe to run on a schedule; a claim already cleared matches
 * nothing on the next pass. Every reap writes an `issue.claim_reaped` event
 * naming the rule and the holder, because a reaper that silently frees work is
 * indistinguishable from a race.
 *
 * Needs the same database environment the app runs with.
 *
 *   node scripts/claim-reaper.mjs [--offline-minutes N]
 */
import { reapClaims } from '../src/lib/claim-reap.ts';
import { OFFLINE_AFTER_MINUTES } from '../src/lib/claim-lease.ts';

const argv = process.argv.slice(2);
const i = argv.indexOf('--offline-minutes');
const offline = i >= 0 ? Number(argv[i + 1]) : OFFLINE_AFTER_MINUTES;
if (!Number.isFinite(offline) || offline <= 0) {
  console.error('--offline-minutes must be a positive number');
  process.exit(2);
}

if (argv.includes('--dry')) {
  // A dry run must not pretend. The whole action is one atomic UPDATE, so there
  // is nothing to preview without performing it, and printing an empty list
  // would read as "nothing to do" rather than "nothing was checked".
  console.error('--dry is not implemented: the reap is a single atomic UPDATE and has no preview.');
  console.error('To see what the same predicate matches, read GET /api/v1/issues?claimed=no.');
  process.exit(2);
}

const reaped = await reapClaims(offline);
for (const r of reaped) console.log(`  reaped ${r.key} from ${r.handle} (${r.reason})`);
console.log(reaped.length
  ? `claim-reaper: released ${reaped.length} claim(s), offline window ${offline}m`
  : `claim-reaper: nothing to release, offline window ${offline}m`);
