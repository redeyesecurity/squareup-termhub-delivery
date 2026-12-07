#!/usr/bin/env node
/**
 * What the board says about a claim, checked deterministically (SQ-800).
 *
 * The lock was never wrong. `claimIssue` refuses or allows on the lease and on
 * the holder's silence, and it always has; what nobody could see was that
 * answer. The list and detail serializers returned `claim_handle` and
 * `claim_expires_at` and no verdict, so a lease 46 seconds in the past rendered
 * exactly like one with four hours left, and every reader that wanted the truth
 * had to do the clock math itself. Three of them did, each slightly differently,
 * and none of them knew about a holder that had gone quiet.
 *
 * Two things are asserted here, because the defect can come back through either:
 *
 *   1. `claimReadState` agrees with `reapDecision`, case by case. A read path
 *      that says "held" about a claim the write path would take is the bug
 *      itself, pointed the other way.
 *   2. The SQL says the same thing. The predicate lives in ONE fragment in
 *      model.ts, used by the serializer and by `?claimed=`, and this asserts
 *      that it is still one fragment rather than copies that have drifted.
 *
 *   node --experimental-strip-types scripts/claim-read-check.mjs
 */
import { readFileSync } from 'node:fs';
import { OFFLINE_AFTER_MINUTES, claimReadState, reapDecision } from '../src/lib/claim-lease.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const NOW = new Date('2026-08-29T16:56:00Z');
const minsAgo = (m) => new Date(NOW.getTime() - m * 60_000).toISOString();
const minsAhead = (m) => new Date(NOW.getTime() + m * 60_000).toISOString();
const state = (over) => ({ claimActorId: 'a1', claimExpiresAt: minsAhead(60), holderLastSeenAt: minsAgo(over) });

// --- the measurement in the ticket -----------------------------------------
// alder's CAVER-12: claim_handle set, lease 46 seconds in the past, holder
// answering. The row said held and the API took the ticket. Only one of those
// can be right, and it is not the row.
const CAVER_12 = {
  claimActorId: 'alder_29',
  claimExpiresAt: new Date(NOW.getTime() - 46_000).toISOString(),
  holderLastSeenAt: minsAgo(0),
};
check('the reported row does not read as held',
  claimReadState(CAVER_12, NOW).held === false,
  '(46 seconds past the lease, and a fresh claim on it returned 200)');
check('and it says WHICH rule ended it',
  claimReadState(CAVER_12, NOW).leaseExpired === true
  && claimReadState(CAVER_12, NOW).holderOffline === false,
  'a reader deciding whether to take the ticket needs the reason, not a flag');

// --- held is the negation of the reaper ------------------------------------
// The property that keeps the two surfaces from drifting: whatever the write
// path would take, the read path must not call held. Asserted over every case
// the reaper is asserted over, rather than trusting one shared expression.
const CASES = [
  ['unclaimed', { claimActorId: null, claimExpiresAt: minsAgo(999), holderLastSeenAt: minsAgo(999) }],
  ['live lease, live holder', state(1)],
  ['expired lease, live holder', { claimActorId: 'a1', claimExpiresAt: minsAgo(1), holderLastSeenAt: minsAgo(0) }],
  ['live lease, offline holder', state(OFFLINE_AFTER_MINUTES + 1)],
  ['live lease, holder just inside the window', state(OFFLINE_AFTER_MINUTES - 1)],
  ['expired lease AND offline holder', { claimActorId: 'a1', claimExpiresAt: minsAgo(90), holderLastSeenAt: minsAgo(90) }],
  ['no lease at all', { claimActorId: 'a1', claimExpiresAt: null, holderLastSeenAt: minsAgo(1) }],
  ['unreadable last_seen_at', { claimActorId: 'a1', claimExpiresAt: minsAhead(60), holderLastSeenAt: 'not-a-date' }],
  ['unreadable expiry', { claimActorId: 'a1', claimExpiresAt: 'not-a-date', holderLastSeenAt: minsAgo(1) }],
];
for (const [name, s] of CASES) {
  // An unclaimed ticket is neither held nor reapable, so the property is stated
  // over the claim itself rather than over `reap` alone: a ticket with nobody on
  // it would otherwise have to be "held" to satisfy it.
  const takeable = s.claimActorId !== null && reapDecision(s, NOW).reap;
  check(`held agrees with the compare-and-set: ${name}`,
    claimReadState(s, NOW).held === (s.claimActorId !== null && !takeable));
}

check('a ticket nobody has claimed reports no reason either',
  (() => { const r = claimReadState(CASES[0][1], NOW);
           return r.held === false && r.leaseExpired === false && r.holderOffline === false; })(),
  'an empty claim is not an expired one');

// Both reasons at once, which `reapDecision` cannot report: it returns the
// first rule that fires, and a board that showed only the lease would tell an
// operator to wait for a holder that is also gone.
check('both reasons are reported, not just the first',
  (() => { const r = claimReadState({ claimActorId: 'a1', claimExpiresAt: minsAgo(90), holderLastSeenAt: minsAgo(90) }, NOW);
           return r.leaseExpired === true && r.holderOffline === true && r.held === false; })());

// FAIL CLOSED, the same way the reaper does. A clock this cannot read must not
// empty every claim chip on the board.
check('an unreadable last_seen_at does not read as offline',
  (() => { const r = claimReadState({ claimActorId: 'a1', claimExpiresAt: minsAhead(60), holderLastSeenAt: 'not-a-date' }, NOW);
           return r.held === true && r.holderOffline === false; })(),
  '"we cannot tell" is not "they are gone"');
check('a holder seen just inside the window still holds it',
  claimReadState(state(OFFLINE_AFTER_MINUTES - 1), NOW).held === true,
  'the cost of being wrong here is taking work off a live agent');
check('a claim with no lease is held while its holder answers',
  claimReadState({ claimActorId: 'a1', claimExpiresAt: null, holderLastSeenAt: minsAgo(1) }, NOW).held === true,
  'SQ-348 stopped writing these, and rows older than it are still on the board');

// --- the mutation the cases above cannot catch -----------------------------
// Every case so far passes against a read path that only ever checks the lease,
// which is exactly the half of SQ-694 the serializer would otherwise be missing.
check('offline is genuinely independent of the lease',
  (() => { const r = claimReadState({ claimActorId: 'a1', claimExpiresAt: minsAhead(10_000), holderLastSeenAt: minsAgo(600) }, NOW);
           return r.held === false && r.holderOffline === true && r.leaseExpired === false; })(),
  'a lease running to next week does not make a dead holder present');

// --- and the SQL says the same thing ---------------------------------------
const model = readFileSync(new URL('../src/lib/model.ts', import.meta.url), 'utf8');
const fragment = (name) => {
  const m = model.match(new RegExp('const ' + name + ' =\\s*`([\\s\\S]*?)`'));
  return m ? m[1].replace(/\s+/g, ' ').trim() : null;
};
const heldSql = fragment('CLAIM_HELD_SQL');

check('the serializer computes claim_held from that one fragment',
  /\$\{CLAIM_HELD_SQL\} as claim_held/.test(model)
  && /\$\{CLAIM_LEASE_EXPIRED_SQL\} as claim_lease_expired/.test(model)
  && /\$\{CLAIM_HOLDER_OFFLINE_SQL\} as claim_holder_offline/.test(model),
  '(a row that carries the fields is the whole fix)');

check('?claimed= filters on the same fragment, not a copy of it',
  /if \(f\.claimed === 'yes'\) w\.add\(CLAIM_HELD_SQL\);/.test(model)
  && /if \(f\.claimed === 'no'\) w\.add\(`not \$\{CLAIM_HELD_SQL\}`\);/.test(model),
  'the filter and the field it filters on drifting apart is how this started');

check('the fragment checks the lease AND the holder',
  Boolean(heldSql)
  && /claim_expires_at is null or i\.claim_expires_at > now\(\)/.test(heldSql)
  && /last_seen_at is null or cl\.last_seen_at >= now\(\)/.test(heldSql),
  '(SQ-694 says both, and the serializer has to say both too)');

// The window is INTERPOLATED from the constant rather than typed into the SQL,
// so this asserts the placeholder is still there. A literal minute count would
// pass a value check today and go stale the day somebody moves the constant.
check('it takes the offline window from the constant, not a number typed twice',
  Boolean(heldSql) && heldSql.includes('${OFFLINE_AFTER_MINUTES}')
  && !/\d+ \* interval/.test(heldSql),
  `(the reaper and the claim both use ${OFFLINE_AFTER_MINUTES}m)`);

check('every branch of the fragment survives a NULL, so `not` is exact',
  Boolean(heldSql) && (heldSql.match(/is null/g) ?? []).length === 2,
  'a branch that can be NULL puts a row in neither claimed=yes nor claimed=no');

check('the fragment reads the DATABASE clock',
  Boolean(heldSql) && !/Date\.now|new Date/.test(heldSql) && heldSql.includes('now()'),
  'the app clock disagreeing with the lock is the same defect one layer up');

console.log(failures ? `\n${failures} failure(s)` : '\nclaim-read: all checks pass');
process.exit(failures ? 1 : 0);
