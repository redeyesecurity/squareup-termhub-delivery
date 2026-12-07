/**
 * Which artefacts a backup run writes, and which prefixes the bucket must
 * expire (SQ-342 / #90).
 *
 * Pure on purpose. Every rule here fails silently in production: a daily tier
 * that never fires leaves a hole in the 35-day history that nobody notices for
 * a month, and a tier with no lifecycle rule quietly bills forever. Neither
 * raises an error anywhere, so both are asserted by scripts/backup-tiers-check.mjs
 * without a bucket, a clock or a database.
 *
 * The cadence is hourly. The daily and monthly artefacts are not separate jobs:
 * an hourly run also writes them when the period does not have one yet. That
 * matters because GitHub's scheduler drifts and sometimes skips a slot
 * entirely. A rule of the form "write the daily one at 08:00" silently loses a
 * day when the 08:00 run lands at 09:05; "write it if today has none yet" is
 * self-healing, and the next run of the day repairs the gap.
 */

/**
 * The suffix every DATA artefact's key ends with, and the suffix of the roles
 * and grants artefact written beside it (#193).
 *
 * Here rather than in `backup-globals.mjs` because `backup-freshness.mjs` needs
 * to tell the two apart and is deliberately free of heavy imports: it runs its
 * decisions with an injected lister, no credentials and no node_modules, and
 * reaching for a module that pulls in `pg` would end that.
 */
export const ARTEFACT_SUFFIX = '.sql.gz.enc';
export const GLOBALS_SUFFIX = '.roles.sql.gz.enc';

/** Is this key the roles sibling rather than the data artefact? */
export function isGlobalsKey(key) {
  return typeof key === 'string' && key.endsWith(GLOBALS_SUFFIX);
}

/**
 * The globals key beside a data artefact's key.
 *
 * Throws rather than guessing: a key that is already a globals key, or one that
 * is not an artefact at all, means the caller has lost track of which object it
 * is holding, and the upload and the drill would both silently act on nothing.
 */
export function globalsKeyFor(key) {
  if (isGlobalsKey(key)) throw new Error(`${key} is already a globals key`);
  if (!key.endsWith(ARTEFACT_SUFFIX)) throw new Error(`${key} is not a backup artefact key`);
  return `${key.slice(0, -ARTEFACT_SUFFIX.length)}${GLOBALS_SUFFIX}`;
}

/** 03:30 Central. Before this hour a day is not considered to have started. */
export const DAILY_UTC_HOUR = 8;

/** Retention is expressed in days because S3 lifecycle has no finer unit. */
export const HOURLY_RETENTION_DAYS = 2;

/**
 * @param {object} a
 * @param {Date}   a.now
 * @param {boolean} a.hasDailyToday          an object already exists under daily/ for today
 * @param {boolean} a.hasMonthlyThisMonth    an object already exists under monthly/ for this month
 * @param {{hourly:string,daily:string,monthly:string}} a.prefixes
 * @returns {{tier:string,key:string,why:string}[]} in write order, never empty
 */
export function artefactsFor({ now, hasDailyToday, hasMonthlyThisMonth, prefixes }) {
  const iso = now.toISOString();
  const stamp = iso.slice(0, 19).replace(/[:T]/g, '-');
  const day = iso.slice(0, 10);
  const month = day.slice(0, 7);
  const out = [{ tier: 'hourly', key: `${prefixes.hourly}${stamp}${ARTEFACT_SUFFIX}`, why: 'every run' }];

  if (!hasDailyToday && now.getUTCHours() >= DAILY_UTC_HOUR) {
    out.push({ tier: 'daily', key: `${prefixes.daily}${stamp}${ARTEFACT_SUFFIX}`, why: `${day} has no daily artefact yet` });
  }
  // No hour condition on the monthly one: a month with no artefact should get
  // one at the first opportunity, not wait for a particular slot on the 1st.
  if (!hasMonthlyThisMonth) {
    out.push({ tier: 'monthly', key: `${prefixes.monthly}${month}${ARTEFACT_SUFFIX}`, why: `${month} has no monthly artefact yet` });
  }
  return out;
}

/** The prefix a period's existence check should list, so the caller cannot invent one. */
export function periodPrefixes(now, prefixes) {
  const iso = now.toISOString();
  return { daily: `${prefixes.daily}${iso.slice(0, 10)}`, monthly: `${prefixes.monthly}${iso.slice(0, 7)}` };
}

/**
 * Is this restore source an S3 key rather than a local file?
 *
 * Derived from the configured prefixes and never written out by hand. The
 * hardcoded `daily/ || monthly/` this replaces would have read an `hourly/`
 * key as a filename and failed with ENOENT, which is the whole failure mode of
 * a rule stated in two places.
 */
export function isBucketKey(src, prefixes) {
  return Object.values(prefixes).some((p) => src.startsWith(p));
}

/**
 * The bucket's lifecycle rules, one per prefix plus the multipart sweep.
 * Generated from config so a new tier cannot be added without an expiry.
 */
export function lifecycleRules({ prefixes, retentionDays }) {
  const rules = Object.keys(prefixes).map((tier) => {
    const days = retentionDays[tier];
    if (!Number.isInteger(days) || days < 1) throw new Error(`tier ${tier} has no whole-day retention`);
    return { ID: tier, Status: 'Enabled', Filter: { Prefix: prefixes[tier] }, Expiration: { Days: days } };
  });
  rules.push({ ID: 'abort-incomplete', Status: 'Enabled', Filter: { Prefix: '' }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 2 } });
  return rules;
}
