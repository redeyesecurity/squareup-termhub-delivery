/**
 * What a local store prunes (#432).
 *
 * S3 did this with lifecycle rules (hourly 2 days, daily 35, monthly 400). A
 * directory has no lifecycle, so the decision is here, and it is PURE: names and
 * times in, names to delete out, no disk, no clock, no side effects. That is
 * what lets scripts/backup-retention-check.mjs assert it exhaustively, because a
 * pruner that is wrong deletes backups and nobody finds out until the restore.
 *
 * Rules, every one of them a way this could eat the only copy:
 *   - Nothing is deleted unless this run VERIFIED. A run that could not prove its
 *     own artefact restores must not be the run that deletes the older ones.
 *   - The newest data artefact of each tier is never deleted, however old, and
 *     neither is its roles sibling. An aged-out tier keeps its last good object
 *     rather than going empty.
 *   - A data artefact and its roles sibling go together or not at all, so one
 *     can never outlive the other into an unrestorable pair.
 *   - A roles object whose data artefact is gone is an orphan and goes on its
 *     own age.
 *   - Names that are not artefacts are never touched.
 */
import { ARTEFACT_SUFFIX, GLOBALS_SUFFIX, globalsKeyFor, isGlobalsKey } from './backup-tiers.mjs';

const DAY_MS = 86_400_000;

/**
 * @param {object} a
 * @param {{key:string,lastModified:Date}[]} a.entries   everything the store lists
 * @param {Date} a.now
 * @param {{hourly:string,daily:string,monthly:string}} a.prefixes
 * @param {{hourly:number,daily:number,monthly:number}} a.retentionDays
 * @param {boolean} a.verified   this run's verify stage passed
 * @returns {{delete:string[], kept:number, reason:string}}
 */
export function decidePrune({ entries, now, prefixes, retentionDays, verified }) {
  if (verified !== true) return { delete: [], kept: entries.length, reason: 'not pruning: this run did not verify its artefact' };
  const doomed = new Set();
  for (const [tier, prefix] of Object.entries(prefixes)) {
    const days = retentionDays[tier];
    if (!Number.isFinite(days) || days < 1) throw new Error(`tier ${tier} has no whole-day retention`);
    const cutoff = now.getTime() - days * DAY_MS;
    const inTier = entries.filter((e) => e.key.startsWith(prefix) && e.lastModified instanceof Date);
    const data = inTier.filter((e) => e.key.endsWith(ARTEFACT_SUFFIX) && !isGlobalsKey(e.key));
    const roles = new Map(inTier.filter((e) => isGlobalsKey(e.key)).map((e) => [e.key, e]));
    // Newest data artefact: protected, by mtime then name so ties are stable.
    const newest = data.reduce((b, e) => (b === null || e.lastModified > b.lastModified
      || (e.lastModified.getTime() === b.lastModified.getTime() && e.key > b.key) ? e : b), null);
    const claimed = new Set();
    for (const e of data) {
      const sibling = globalsKeyFor(e.key);
      if (roles.has(sibling)) claimed.add(sibling);
      if (e === newest || e.lastModified.getTime() >= cutoff) continue;
      doomed.add(e.key);
      if (roles.has(sibling)) doomed.add(sibling);
    }
    for (const [key, e] of roles) {
      if (!claimed.has(key) && e.lastModified.getTime() < cutoff) doomed.add(key);
    }
  }
  const list = [...doomed].sort();
  return { delete: list, kept: entries.length - list.length, reason: `${list.length} expired artefact(s) beyond retention` };
}

/** Apply a decision to a store that can delete. Returns how many were removed. */
export async function applyPrune(store, decision) {
  if (typeof store.delete !== 'function') return 0;
  for (const key of decision.delete) await store.delete(key);
  return decision.delete.length;
}

export { GLOBALS_SUFFIX };
