#!/usr/bin/env node
/**
 * The local pruner's decisions, pure, no disk (#432).
 *
 * A pruner that is wrong deletes the only copy, so each case is one way that
 * could happen.
 *
 *   node scripts/backup-retention-check.mjs
 */
import { backups } from '../infra/backups-config.mjs';
import { decidePrune } from './lib/backup-retention.mjs';

let bad = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`); if (!ok) bad++; };

const now = new Date('2026-11-24T12:00:00Z');
const ago = (d) => new Date(now.getTime() - d * 86_400_000);
const e = (key, d) => ({ key, lastModified: ago(d) });
const run = (entries, extra = {}) => decidePrune({ entries, now, prefixes: backups.prefixes, retentionDays: backups.retentionDays, verified: true, ...extra });
const pair = (tier, stamp, d) => [e(`${tier}/${stamp}.sql.gz.enc`, d), e(`${tier}/${stamp}.roles.sql.gz.enc`, d)];

// THE GATE: an unverified run deletes nothing, whatever is old.
const old = [...pair('hourly', 'a', 10), ...pair('hourly', 'b', 0.1)];
check('an unverified run deletes nothing', run(old, { verified: false }).delete.length === 0);
check('verified must be exactly true', run(old, { verified: 'yes' }).delete.length === 0 && run(old, { verified: undefined }).delete.length === 0);

// Per-tier windows from the config: hourly 2, daily 35, monthly 400.
const d1 = run([...pair('hourly', 'old', 3), ...pair('hourly', 'new', 0.5)]).delete;
check('an hourly pair older than 2 days goes, both halves', d1.join() === 'hourly/old.roles.sql.gz.enc,hourly/old.sql.gz.enc');
check('an hourly pair inside 2 days stays', run([...pair('hourly', 'x', 1.9), ...pair('hourly', 'y', 0.1)]).delete.length === 0);
check('a daily artefact of 34 days stays, 36 goes',
  run([...pair('daily', 'd34', 34), ...pair('daily', 'd36', 36), ...pair('daily', 'fresh', 0)]).delete.join() === 'daily/d36.roles.sql.gz.enc,daily/d36.sql.gz.enc');
check('a monthly artefact of 399 days stays, 401 goes',
  run([...pair('monthly', 'm399', 399), ...pair('monthly', 'm401', 401), ...pair('monthly', 'now', 1)]).delete.join() === 'monthly/m401.roles.sql.gz.enc,monthly/m401.sql.gz.enc');

// NEVER THE LAST ONE. A job that has been failing for three days has only
// expired artefacts, and the newest of them is the only copy there is.
const only = run([...pair('hourly', 'a', 5), ...pair('hourly', 'b', 4)]).delete;
check('the newest of a fully expired tier is kept, with its roles', only.join() === 'hourly/a.roles.sql.gz.enc,hourly/a.sql.gz.enc');
check('a single expired artefact is never deleted', run(pair('daily', 'solo', 900)).delete.length === 0);

// A pair goes together or not at all.
const lone = run([e('hourly/p.sql.gz.enc', 5), e('hourly/q.sql.gz.enc', 0.1), e('hourly/q.roles.sql.gz.enc', 0.1)]).delete;
check('an expired data artefact with no roles sibling goes alone', lone.join() === 'hourly/p.sql.gz.enc');
const orphanOld = run([e('hourly/z.roles.sql.gz.enc', 5), ...pair('hourly', 'q', 0.1)]).delete;
check('an expired orphan roles object goes on its own age', orphanOld.join() === 'hourly/z.roles.sql.gz.enc');
const orphanNew = run([e('hourly/z.roles.sql.gz.enc', 0.5), ...pair('hourly', 'q', 0.1)]).delete;
check('a recent orphan roles object is left alone', orphanNew.length === 0);
const keptSibling = run([e('hourly/k.sql.gz.enc', 0.2), e('hourly/k.roles.sql.gz.enc', 5)]).delete;
check('a roles sibling is never deleted while its data artefact is kept', keptSibling.length === 0);

// Tiers do not bleed into each other, and the newest is per tier.
const tiers = run([...pair('hourly', 'h', 9), ...pair('daily', 'd', 9), ...pair('monthly', 'm', 9)]).delete;
check('each tier keeps its own newest even when all are expired or recent', tiers.length === 0);

// Things that are not artefacts are never touched.
check('unknown names and other directories are ignored',
  run([e('hourly/notes.txt', 900), e('other/x.sql.gz.enc', 900), ...pair('hourly', 'n', 0)]).delete.length === 0);

// Stable and complete.
check('the answer is sorted and has no duplicates',
  (() => { const r = run([...pair('hourly', 'b', 9), ...pair('hourly', 'a', 8), ...pair('hourly', 'n', 0)]).delete; return r.join() === [...new Set(r)].sort().join() && r.length === 4; })());
check('an empty store prunes nothing', run([]).delete.length === 0);
let refused = false;
try { run(old, { retentionDays: { hourly: 0, daily: 35, monthly: 400 } }); } catch { refused = true; }
check('a tier with no whole-day retention is refused, not treated as "delete all"', refused);

console.log(bad ? `\nbackup-retention-check: ${bad} case(s) failed` : '\nbackup-retention-check: OK');
process.exit(bad ? 1 : 0);
