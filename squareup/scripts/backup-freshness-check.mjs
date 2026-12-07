#!/usr/bin/env node
/**
 * The decisions in scripts/lib/backup-freshness.mjs, asserted without a bucket
 * and without a network (#244).
 *
 * Every case is one way the alarm could be worse than no alarm at all.
 *
 *   node scripts/backup-freshness-check.mjs
 */
import { STALE_AFTER_HOURS, check as freshness, newestHourly, staleAfterHours, verdict } from './lib/backup-freshness.mjs';
import { globalsKeyFor } from './lib/backup-tiers.mjs';

let bad = 0;
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) bad++;
}

const now = new Date('2026-09-19T18:00:00Z');
const ago = (h) => new Date(now.getTime() - h * 3_600_000);

// A fresh backup says nothing. An alarm that speaks every hour is the thing this
// whole change exists to stop.
check('a backup inside the window is silent', verdict(ago(0.5), now) === null);
check('a backup just inside the window is silent', verdict(ago(STALE_AFTER_HOURS - 0.1), now) === null);

// And a stale one says so, with the age, because "check the backups" without a
// number is a line people learn to scroll past.
const stale = verdict(ago(30), now);
check('a stale backup raises', typeof stale === 'string' && stale.includes('NO BACKUP IN'));
check('the age is in the line', String(stale).includes('30.0 HOURS'));
check('the newest artefact time is in the line', String(stale).includes('2026-09-18T12:00:00.000Z'));

// AN EMPTY BUCKET IS NOT A FRESH ONE. `newest === null` reaching a date
// comparison would read as an age of NaN and compare false, so an empty bucket
// would be silently healthy. That is the failure this check is most worth having.
const empty = verdict(null, now);
check('an empty bucket raises', typeof empty === 'string' && empty.includes('NO BACKUP ARTEFACT AT ALL'));

// "We could not check" is a DIFFERENT fact from "there is no backup". Reporting
// the first as the second is how an alarm gets ignored: it cries outage on every
// credential hiccup, and then nobody believes the real one.
const unknown = verdict(undefined, now);
check('an unreadable bucket says so rather than claiming staleness', typeof unknown === 'string'
  && unknown.includes('UNKNOWN') && !unknown.includes('NO BACKUP IN'));

// The threshold is two missed hourly runs plus slack, not a round number picked
// for looking sensible. Pinned so a later edit is a decision.
check('an hourly job gets three hours', staleAfterHours(1) === 3);
// The DS1520 job is daily (#401). A three hour window would cry outage for 21
// hours of every healthy day, so the window follows the cadence.
check('the daily job gets a day plus the same slack', staleAfterHours(24) === 27 && STALE_AFTER_HOURS === 27);
check('a 20 hour old artefact is silent for a daily job', verdict(ago(20), now) === null);
check('a 28 hour old artefact raises for a daily job', String(verdict(ago(28), now)).includes('NO BACKUP IN 28.0 HOURS'));

// The store is a listing: {key, lastModified}. Paging is the S3 backend's job and
// is asserted in scripts/backup-store-check.mjs; here the listing is literal.
const listing = (entries) => ({ list: async () => entries });
const newest = await newestHourly(listing([
  { key: 'hourly/a.sql.gz.enc', lastModified: ago(50) },
  { key: 'hourly/b.sql.gz.enc', lastModified: ago(2) },
]));
check('the newest of the listing is returned', newest.getTime() === ago(2).getTime());

// An object with no LastModified must not crash the walk or count as newest.
const n2 = await newestHourly(listing([{ key: 'hourly/x.sql.gz.enc' }, { key: 'hourly/y.sql.gz.enc', lastModified: ago(1) }]));
check('objects with no timestamp are skipped', n2.getTime() === ago(1).getTime());

// An empty store is empty, not a crash.
const n3 = await newestHourly(listing([]));
check('an empty listing yields null rather than throwing', n3 === null);

// THE ROLES SIBLING IS NOT A BACKUP (#193). It sits under the same prefix and is
// written a moment later, so it is the newest object in the bucket on nearly
// every run. Counting it would mean a job that wrote roles and no data read as
// fresh, which is the one case where the difference matters.
const dataKey = 'hourly/2026-09-19-16-30-00.sql.gz.enc';
const n4 = await newestHourly(listing([
  { key: dataKey, lastModified: ago(5) },
  { key: globalsKeyFor(dataKey), lastModified: ago(1) },
]));
check('a roles object is not mistaken for something to restore from',
  n4.getTime() === ago(5).getTime());
check('and the stale verdict follows from the data artefact, not the roles one',
  String(verdict(n4, now, 3)).includes('NO BACKUP IN 5.0 HOURS'));

// FROM A REAL LOCAL ROOT (#432): fresh, stale, empty, and unreadable.
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { claimTempDir } from './lib/tmpdir.mjs';
import { join } from 'node:path';
import { localStore } from './lib/backup-store.mjs';
const { dir: root, release } = claimTempDir('sq-fresh-');
const put = (rel, ageH) => {
  mkdirSync(join(root, rel.split('/')[0]), { recursive: true });
  const f = join(root, rel); writeFileSync(f, 'x');
  const t = new Date(Date.now() - ageH * 3_600_000); utimesSync(f, t, t);
};
const store = localStore(root);
const realNow = new Date();
const emptyLine = await freshness(store, realNow);
check('an empty local root raises, it does not read as fresh', String(emptyLine).includes('NO BACKUP ARTEFACT AT ALL'));
put('hourly/2026-11-24-03-27-00.sql.gz.enc', 2);
put('hourly/2026-11-24-03-27-00.roles.sql.gz.enc', 0.1);
check('a fresh artefact in a local root is silent', await freshness(store, realNow) === null);
rmSync(join(root, 'hourly'), { recursive: true });
put('hourly/2026-11-22-03-27-00.sql.gz.enc', 40);
const staleLine = await freshness(store, realNow);
check('a stale local artefact raises with the age', String(staleLine).includes('NO BACKUP IN 40.0 HOURS'));
rmSync(root, { recursive: true });
const gone = await freshness(localStore(root), realNow);
check('an unreadable (missing) local root says UNKNOWN, not stale and not empty',
  String(gone).includes('UNKNOWN') && String(gone).includes(root) && !String(gone).includes('NO BACKUP'));

console.log(bad ? `\nbackup-freshness-check: ${bad} case(s) failed` : '\nbackup-freshness-check: OK');
process.exit(bad ? 1 : 0);
