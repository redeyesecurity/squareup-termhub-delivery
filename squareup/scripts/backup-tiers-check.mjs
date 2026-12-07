#!/usr/bin/env node
/**
 * The backup cadence, retention and key custody rules, checked deterministically
 * (SQ-342 / #90).
 *
 * Everything asserted here fails quietly in production. A daily tier that stops
 * firing leaves a hole in the 35-day history that surfaces a month later, when
 * it is needed. A tier with no lifecycle rule bills forever and nobody notices.
 * A restore that reads an `hourly/` key as a filename fails with ENOENT and
 * looks like a typo. So none of it waits for a real bucket.
 *
 *   node scripts/backup-tiers-check.mjs
 */
import { backups } from '../infra/backups-config.mjs';
import {
  artefactsFor, DAILY_UTC_HOUR, HOURLY_RETENTION_DAYS, isBucketKey, lifecycleRules, periodPrefixes,
} from './lib/backup-tiers.mjs';
import { decryptFailureAdvice, KCV_LABEL, keyCheckValue } from './lib/backup-key.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const P = backups.prefixes;
const at = (iso, extra = {}) => artefactsFor({
  now: new Date(iso), hasDailyToday: false, hasMonthlyThisMonth: true, prefixes: P, ...extra,
});
const tiers = (list) => list.map((a) => a.tier);

// --- cadence ----------------------------------------------------------------
// The ticket asks for an hourly RPO and a two-day hourly shelf. Those are the
// numbers, so those are the assertions: comparing the code to itself would pass
// for whatever cadence it happened to have.
check('the hourly tier is kept for two days',
  HOURLY_RETENTION_DAYS === 2 && backups.retentionDays.hourly === 2,
  `(is ${backups.retentionDays.hourly}d)`);
check('the daily tier is still kept for 35 days', backups.retentionDays.daily === 35);
check('the monthly tier is still kept for 400 days', backups.retentionDays.monthly === 400);

check('every run writes an hourly artefact',
  tiers(at('2026-08-28T02:30:00Z')).includes('hourly'));
check('a run before the daily slot writes the hourly one only',
  JSON.stringify(tiers(at('2026-08-28T02:30:00Z'))) === '["hourly"]',
  `(the daily slot is ${DAILY_UTC_HOUR}:00 UTC)`);
check('the run at the daily slot writes the daily artefact too',
  JSON.stringify(tiers(at('2026-08-28T08:30:00Z'))) === '["hourly","daily"]');

// The reason the rule is "has none yet" rather than "is the 08:00 run".
check('a late scheduler still gets a daily artefact for that day',
  tiers(at('2026-08-28T09:05:00Z')).includes('daily'),
  '(GitHub cron drifts and skips slots; a fixed hour loses the whole day)');
check('once the day has one, later runs do not write another',
  JSON.stringify(tiers(at('2026-08-28T14:30:00Z', { hasDailyToday: true }))) === '["hourly"]');

check('a month with no artefact gets one at the first run',
  tiers(at('2026-09-01T00:30:00Z', { hasMonthlyThisMonth: false })).includes('monthly'));
check('a missed 1st is repaired later in the month',
  tiers(at('2026-09-04T11:30:00Z', { hasMonthlyThisMonth: false })).includes('monthly'),
  '(the old rule fired only on a date ending -01)');
check('a month that has one is left alone',
  !tiers(at('2026-09-04T11:30:00Z', { hasMonthlyThisMonth: true })).includes('monthly'));

check('a run never produces nothing', at('2026-08-28T03:00:00Z', { hasDailyToday: true }).length >= 1);

// --- keys -------------------------------------------------------------------
check('the monthly key is one fixed key per month, so a repair overwrites',
  at('2026-09-04T11:30:00Z', { hasMonthlyThisMonth: false })
    .find((a) => a.tier === 'monthly').key === 'monthly/2026-09.sql.gz.enc');
check('hourly and daily keys carry the full timestamp',
  at('2026-08-28T08:30:00Z').every((a) => a.tier === 'monthly' || a.key.includes('2026-08-28-08-30-00')));
check('the existence checks list the period, not the whole tier',
  periodPrefixes(new Date('2026-08-28T08:30:00Z'), P).daily === 'daily/2026-08-28'
  && periodPrefixes(new Date('2026-08-28T08:30:00Z'), P).monthly === 'monthly/2026-08');

// --- restore source resolution ----------------------------------------------
check('an hourly key is recognised as a bucket key',
  isBucketKey('hourly/2026-08-28-09-30-00.sql.gz.enc', P),
  '(a hardcoded daily/||monthly/ read this as a filename)');
check('daily and monthly keys still are',
  isBucketKey('daily/x.sql.gz.enc', P) && isBucketKey('monthly/2026-08.sql.gz.enc', P));
check('a local path is not', !isBucketKey('/tmp/dump.sql.gz.enc', P) && !isBucketKey('dump.enc', P));
check('every configured tier is recognised, so a new one cannot be missed',
  Object.values(P).every((p) => isBucketKey(`${p}whatever`, P)));

// --- lifecycle --------------------------------------------------------------
const rules = lifecycleRules(backups);
check('every prefix has an expiry rule',
  Object.keys(P).every((t) => rules.some((r) => r.ID === t
    && r.Filter.Prefix === P[t] && r.Expiration.Days === backups.retentionDays[t])));
check('the incomplete-upload sweep survives', rules.some((r) => r.ID === 'abort-incomplete'));
check('a tier with no retention is refused rather than stored forever', (() => {
  try {
    lifecycleRules({ prefixes: { ...P, weekly: 'weekly/' }, retentionDays: backups.retentionDays });
    return false;
  } catch { return true; }
})());
check('a fractional retention is refused: S3 expiry is whole days', (() => {
  try { lifecycleRules({ prefixes: { hourly: 'hourly/' }, retentionDays: { hourly: 0.5 } }); return false; }
  catch { return true; }
})());

// --- key custody ------------------------------------------------------------
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
check('a key check value is stable', keyCheckValue(KEY_A) === keyCheckValue(KEY_A));
check('two keys give different check values', keyCheckValue(KEY_A) !== keyCheckValue(KEY_B));
check('a check value is 8 hex characters and not a slice of the key',
  /^[0-9a-f]{8}$/.test(keyCheckValue(KEY_A)) && !KEY_A.includes(keyCheckValue(KEY_A)));
check('the label is fixed, because every recorded check value depends on it',
  KCV_LABEL === 'squareup-backup-key-check-v1');
check('a malformed key is refused rather than fingerprinted', (() => {
  for (const bad of ['', 'abc', 'g'.repeat(64), null, undefined, 'a'.repeat(63)]) {
    try { keyCheckValue(bad); return false; } catch { /* expected */ }
  }
  return true;
})());

check('a wrong key is named as a wrong key, not a damaged artefact',
  decryptFailureAdvice(keyCheckValue(KEY_B), KEY_A).startsWith('WRONG KEY'));
check('the advice names both check values so the right copy can be found', (() => {
  const m = decryptFailureAdvice(keyCheckValue(KEY_B), KEY_A);
  return m.includes(keyCheckValue(KEY_A)) && m.includes(keyCheckValue(KEY_B));
})());
check('the right key with a bad artefact points at the artefact instead',
  decryptFailureAdvice(keyCheckValue(KEY_A), KEY_A).includes('artefact itself is damaged'));
check('an unstamped artefact says so rather than guessing',
  decryptFailureAdvice(null, KEY_A).includes('predates'));
check('advice never prints the key it was given',
  !decryptFailureAdvice(keyCheckValue(KEY_B), KEY_A).includes(KEY_A),
  '(the whole point is that it is safe to paste into a ticket)');

console.log(failures ? `\n${failures} failure(s)` : '\nbackup-tiers: all checks pass');
process.exit(failures ? 1 : 0);
