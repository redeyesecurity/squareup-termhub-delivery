#!/usr/bin/env node
/**
 * Retention planner, pinned on fixed vectors (SQ-987 slice 2,
 * redeye_squareup#274).
 *
 * src/lib/retention-plan.ts has no imports and no database, same discipline
 * as audit-chain.ts/audit-chain-check.mjs: the purge's correctness rests on
 * "is this row expired" and "is this row held" answering identically
 * wherever they are asked (the API route, the nightly script, this check),
 * and a database-backed test cannot pin that as cheaply or as fast in CI.
 *
 *   node --experimental-strip-types scripts/retention-check.mjs
 */
import { isExpired, isHeld, planRow, resolvePolicy } from '../src/lib/retention-plan.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const NOW = new Date('2026-09-20T12:00:00.000Z');
const days = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

/* --------------------------------------------------------- resolvePolicy */

console.log('resolvePolicy: most specific scope wins');
{
  const policies = [
    { tenant: 'default', scope_type: 'tenant', scope_key: null, kind: 'messages', days: 365 },
    { tenant: 'default', scope_type: 'project', scope_key: 'SQ', kind: 'messages', days: 90 },
    { tenant: 'default', scope_type: 'room', scope_key: 'main', kind: 'messages', days: 30 },
  ];
  const roomRow = { tenant: 'default', kind: 'messages', created_at: NOW, room_key: 'main', project_key: 'SQ' };
  const projectOnlyRow = { tenant: 'default', kind: 'messages', created_at: NOW, room_key: 'sandbox', project_key: 'SQ' };
  const tenantOnlyRow = { tenant: 'default', kind: 'messages', created_at: NOW, room_key: 'other', project_key: 'OTHER' };

  check('a row in a room with its own policy uses the room policy (30)', resolvePolicy(roomRow, policies)?.days === 30);
  check('a row with no room policy but a project policy uses the project policy (90)', resolvePolicy(projectOnlyRow, policies)?.days === 90);
  check('a row matching neither room nor project falls back to the tenant policy (365)', resolvePolicy(tenantOnlyRow, policies)?.days === 365);
  check('a different tenant never matches', resolvePolicy({ ...roomRow, tenant: 'other' }, policies) === null);
  check('a different kind never matches', resolvePolicy({ ...roomRow, kind: 'comments' }, policies) === null);
}

console.log('resolvePolicy: no policy at all, and null days, both mean keep forever');
{
  const noPolicyRow = { tenant: 'default', kind: 'attachments', created_at: days(9999) };
  check('no policy row resolves to null', resolvePolicy(noPolicyRow, []) === null);
  check('isExpired is false with a null policy', isExpired(noPolicyRow, null, NOW) === false);

  const nullDaysPolicy = { tenant: 'default', scope_type: 'tenant', scope_key: null, kind: 'attachments', days: null };
  check('an explicit null-days policy resolves and never expires',
    resolvePolicy(noPolicyRow, [nullDaysPolicy])?.days === null &&
    isExpired(noPolicyRow, resolvePolicy(noPolicyRow, [nullDaysPolicy]), NOW) === false);
}

/* -------------------------------------------------------------- isExpired */

console.log('isExpired: ordinary (non-audit) age check');
{
  const policy = { tenant: 'default', scope_type: 'tenant', scope_key: null, kind: 'comments', days: 30 };
  const old = { tenant: 'default', kind: 'comments', created_at: days(31) };
  const fresh = { tenant: 'default', kind: 'comments', created_at: days(1) };
  const boundary = { tenant: 'default', kind: 'comments', created_at: days(30) };
  check('older than the window is expired', isExpired(old, policy, NOW) === true);
  check('newer than the window is not', isExpired(fresh, policy, NOW) === false);
  check('exactly at the boundary is not yet expired (strict less-than)', isExpired(boundary, policy, NOW) === false);
}

console.log('isExpired: audit rows and the anchor');
// The chain must stay verifiable FORWARD from a retained anchor: retention
// may delete only the OLD prefix at or before an anchor whose own row is
// past the policy window, and must never touch anything after the current
// anchor (the unanchored tail; a gap there breaks verification of
// everything after it). This is the inverse of "protect everything at or
// before the anchor" -- that direction is the bug this check pins against
// regressing to.
{
  const policy = { tenant: 'default', scope_type: 'tenant', scope_key: null, kind: 'audit', days: 30 };
  // Coordinator's worked case: anchor at seq 10, and the anchor's OWN row is
  // older than the window. Rows 1..10 (at or before the anchor) are
  // purgeable "by construction"; rows 11..N are kept even if individually
  // old, because they are past the anchor and have no attested base.
  const oldAnchor = { seq: 10, at: days(60) }; // older than the 30-day window
  const freshAnchor = { seq: 10, at: days(1) }; // NOT older than the window

  const row5 = { tenant: 'default', kind: 'audit', created_at: days(90), seq: 5 };
  const row10 = { tenant: 'default', kind: 'audit', created_at: days(60), seq: 10 };
  const row11old = { tenant: 'default', kind: 'audit', created_at: days(90), seq: 11 }; // "kept even if old"
  const row11fresh = { tenant: 'default', kind: 'audit', created_at: days(1), seq: 11 };
  const rowNoSeq = { tenant: 'default', kind: 'audit', created_at: days(90) };

  check('row 5, at or before a qualifying anchor (seq 10): purgeable',
    isExpired(row5, policy, NOW, oldAnchor) === true);
  check('row 10, exactly AT the qualifying anchor: purgeable (seq <= anchor.seq)',
    isExpired(row10, policy, NOW, oldAnchor) === true);
  check('row 11, past the qualifying anchor, is kept EVEN THOUGH it is old',
    isExpired(row11old, policy, NOW, oldAnchor) === false);
  check('row 11, past the anchor and fresh: kept for the ordinary reason too',
    isExpired(row11fresh, policy, NOW, oldAnchor) === false);
  check('no anchor OLDER than the window: nothing purgeable, even row 5 which is individually old',
    isExpired(row5, policy, NOW, freshAnchor) === false);
  check('no anchor at all (null): nothing purgeable',
    isExpired(row5, policy, NOW, null) === false);
  check('a row missing seq entirely is never purgeable, anchor or not',
    isExpired(rowNoSeq, policy, NOW, oldAnchor) === false);
}

/* ------------------------------------------------------------------ isHeld */

console.log('isHeld: a hold on room/project/issue/actor blocks; released does not');
{
  const row = { tenant: 'default', kind: 'comments', created_at: NOW, room_key: 'main', project_key: 'SQ', issue_key: 'SQ-1', actor_id: 'actor-1' };

  check('an active room hold blocks a row in that room',
    isHeld(row, [{ tenant: 'default', scope_type: 'room', scope_key: 'main', released_at: null }]) === true);
  check('an active project hold blocks a row in that project',
    isHeld(row, [{ tenant: 'default', scope_type: 'project', scope_key: 'SQ', released_at: null }]) === true);
  check('an active issue hold blocks a row on that issue',
    isHeld(row, [{ tenant: 'default', scope_type: 'issue', scope_key: 'SQ-1', released_at: null }]) === true);
  check('an active actor hold blocks a row authored by that actor',
    isHeld(row, [{ tenant: 'default', scope_type: 'actor', scope_key: 'actor-1', released_at: null }]) === true);
  check('a hold on a DIFFERENT room does not block',
    isHeld(row, [{ tenant: 'default', scope_type: 'room', scope_key: 'other', released_at: null }]) === false);
  check('a RELEASED hold does not block, even for the same scope',
    isHeld(row, [{ tenant: 'default', scope_type: 'room', scope_key: 'main', released_at: '2026-09-01T00:00:00Z' }]) === false);
  check('a hold in a different tenant does not block',
    isHeld({ ...row, tenant: 'other' }, [{ tenant: 'default', scope_type: 'room', scope_key: 'main', released_at: null }]) === false);
  check('no holds at all: never held', isHeld(row, []) === false);
}

/* ------------------------------------------------------------------ planRow */

console.log('planRow: held wins over expired in the final purge decision');
{
  const policy = { tenant: 'default', scope_type: 'tenant', scope_key: null, kind: 'messages', days: 30 };
  const row = { tenant: 'default', kind: 'messages', created_at: days(90), room_key: 'main' };
  const noHold = planRow(row, [policy], [], NOW);
  check('expired and not held: purge is true', noHold.expired === true && noHold.held === false && noHold.purge === true);

  const held = planRow(row, [policy], [{ tenant: 'default', scope_type: 'room', scope_key: 'main', released_at: null }], NOW);
  check('expired AND held: purge is false even though expired is still reported true',
    held.expired === true && held.held === true && held.purge === false);

  const notExpired = planRow({ ...row, created_at: days(1) }, [policy], [], NOW);
  check('not expired: purge is false regardless of holds', notExpired.expired === false && notExpired.purge === false);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
