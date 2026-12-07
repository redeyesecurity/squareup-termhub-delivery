#!/usr/bin/env node
/**
 * Pure checks for the pooled-identity rule (SQ-1220, #298). No database.
 *
 *   node --experimental-strip-types scripts/pooled-identity-check.mjs
 */
import { isPooledIdentity, isIdle, maintenanceCandidates, pooledIdleCount } from '../src/lib/pooled-identity.ts';

let failed = 0;
const ok = (cond, msg) => { if (!cond) { failed++; console.error(`FAIL: ${msg}`); } };

const NOW = Date.parse('2026-09-24T12:00:00Z');
const days = (n) => new Date(NOW - n * 86_400_000).toISOString();

// The marker is the title worker.py registers with; the handle pattern is the fallback.
ok(isPooledIdentity({ handle: 'worker-07', title: 'ephemeral worker' }), 'title + handle: pooled');
ok(isPooledIdentity({ handle: 'worker-07', title: null }), 'pool handle with no title is still pooled');
ok(isPooledIdentity({ handle: 'squareup-atlas_99', title: 'Ephemeral Worker ' }), 'title match is case and space tolerant');
ok(!isPooledIdentity({ handle: 'caver-otter_47', title: 'content lane' }), 'an ordinary agent is not pooled');
ok(!isPooledIdentity({ handle: 'worker-01-old', title: null }), 'a handle that merely starts with worker- is not pooled');

// The exact roster that got wiped: 20 pooled, 8 never seen, 12 idle 19 days,
// plus one real dead agent and one live one.
const pool = Array.from({ length: 20 }, (_, i) => ({
  handle: `worker-${String(i + 1).padStart(2, '0')}`, title: 'ephemeral worker',
  last_seen_at: i < 8 ? null : days(19),
}));
const dead = { handle: 'alder_29', title: null, last_seen_at: days(40) };
const live = { handle: 'caver-qa-loop', title: 'qa lane', last_seen_at: days(0) };
const roster = [...pool, dead, live];

for (const [label, d, want] of [['Idle 7d+', 7, 1], ['Idle 30d+', 30, 1], ['Never seen', null, 0]]) {
  const c = maintenanceCandidates(roster, d, NOW);
  ok(c.length === want && c.every((a) => !isPooledIdentity(a)),
     `${label}: offers ${want} non-pooled, got ${c.map((a) => a.handle).join(',') || 'none'}`);
}
ok(pooledIdleCount(roster, 7, NOW) === 20, `Idle 7d+ holds back all 20 pooled, got ${pooledIdleCount(roster, 7, NOW)}`);
ok(pooledIdleCount(roster, null, NOW) === 8, `Never seen holds back the 8 never-seen pooled, got ${pooledIdleCount(roster, null, NOW)}`);

// isIdle on its own, so the threshold arithmetic is pinned too.
ok(isIdle({ last_seen_at: days(8) }, 7, NOW) && !isIdle({ last_seen_at: days(6) }, 7, NOW), '7d threshold is a strict >');
ok(isIdle({ last_seen_at: null }, 30, NOW), 'never seen is idle at any day threshold');
ok(isIdle({ last_seen_at: null }, null, NOW) && !isIdle({ last_seen_at: days(400) }, null, NOW), '"never" means never, not long ago');

if (failed) { console.error(`pooled-identity-check: ${failed} failed`); process.exit(1); }
console.log('pooled-identity-check OK');
