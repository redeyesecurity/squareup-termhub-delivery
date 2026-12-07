/**
 * Has a backup happened lately? (#244)
 *
 * WHY THIS IS NOT IN scripts/backup.mjs. Moving the routine `backup ok` line out
 * of #main is only safe if something notices the ABSENCE of one. A job cannot
 * alarm about not running: SQ-810 was four consecutive backup runs that died
 * with zero steps and an empty log, and it was found by a sweeper looking at the
 * workflow rather than by anything the backup itself could have said.
 *
 * So the check reads the STORE (the local backup directory, or the bucket when the s3 backend is selected), not the room. An artefact is what a restore
 * needs; a chat line only proves a message was posted. If the two ever disagree,
 * the store is right.
 *
 * It is called from board-hygiene, which runs hourly on its own schedule and its
 * own workflow. Two jobs watching each other costs no new cron and no new
 * credential. What it does NOT cover is both of them stopping at once, which is
 * a bigger failure than this check is shaped for and is named here so nobody
 * mistakes it for covered.
 */
import { backups } from '../../infra/backups-config.mjs';
import { newestData, openStore } from './backup-store.mjs';

/**
 * The store is injected, so the decisions in this file, verdict() and
 * newestHourly(), run with a literal listing and no disk, no AWS and no
 * node_modules (scripts/backup-freshness-check.mjs). The AWS SDK is only ever
 * loaded by the s3 backend, lazily.
 */

/**
 * How long before the newest hourly-tier artefact is "stale": two missed runs
 * plus slack for a run that retries. An hourly job gets three hours. The DS1520
 * job is daily (#401), so it gets a day and the same three hours of slack, or
 * the alarm would cry outage for 21 hours of every healthy day.
 */
export function staleAfterHours(runEveryHours = backups.runEveryHours) {
  return runEveryHours <= 1 ? 3 : runEveryHours + 3;
}
export const STALE_AFTER_HOURS = staleAfterHours();

/**
 * newestHourly returns the most recent hourly DATA artefact's timestamp, or null
 * when the store holds none. Throws when the store cannot be read.
 *
 * The roles siblings under the same prefix are skipped (#193). What this alarm
 * answers is "is there something recent to restore FROM", and 5.6 KB of CREATE
 * ROLE is not that. They are written seconds after the data object they belong
 * to, so counting them would almost never change the age, and the one run where
 * it did would be a run that wrote roles and no data.
 *
 * Paging is the store's business: the S3 backend walks every page, because
 * taking the first 1000 keys and calling the newest of those "the newest" reads
 * as fresh forever once the prefix grows past a page.
 */
export async function newestHourly(store) {
  const hit = newestData(await store.list(backups.prefixes.hourly));
  return hit ? hit.lastModified : null;
}

/**
 * verdict turns an age into something to say, or null when there is nothing to
 * say. Pure, so the decision is testable without a store.
 *
 * A store that cannot be read is NOT reported as stale. "We could not check" is
 * a different fact from "there is no recent backup", and reporting the first as
 * the second trains people to ignore it. It returns its own line instead.
 */
export function verdict(newest, now = new Date(), staleAfter = STALE_AFTER_HOURS, where = 'the backup store') {
  if (newest === undefined) {
    return `backup freshness UNKNOWN: could not read ${where}. This is not a report that backups are missing, it is a report that nothing checked.`;
  }
  if (newest === null) {
    return `NO BACKUP ARTEFACT AT ALL under the hourly prefix of ${where}. Either nothing has ever run against it, or retention has expired everything, and both mean there is nothing to restore from.`;
  }
  const ageH = (now.getTime() - newest.getTime()) / 3_600_000;
  if (ageH < staleAfter) return null;
  return `NO BACKUP IN ${ageH.toFixed(1)} HOURS. The newest hourly artefact is from ${newest.toISOString()}, and the job is expected every ${backups.runEveryHours} hour(s). `
    + 'Check the backup job: a run that never starts reports nothing, which is what this line exists to replace.';
}

/** check is the whole thing: read the store, decide, return a line or null. */
export async function check(store, now = new Date()) {
  let s;
  let newest;
  try {
    s = store ?? openStore();
    newest = await newestHourly(s);
  } catch (e) {
    console.error('[backup-freshness] could not read the backup store:', e.message);
    return verdict(undefined, now, STALE_AFTER_HOURS, s ? s.describe() : undefined);
  }
  return verdict(newest, now, STALE_AFTER_HOURS, s.describe());
}
