/**
 * Pooled worker identities (SQ-1220, #298). ai-context's `tools/worker.py`
 * spawns ephemeral workers under a fixed pool of handles, `worker-01` ..
 * `worker-20`, each registered with the title `ephemeral worker`. A pooled
 * identity is idle by design between spawns and eight of them had never been
 * seen at all, so the "Idle 7d+ / 30d+ / Never seen" maintenance filters
 * selected the whole pool and an admin deactivated all twenty in one click.
 * Every spawn after that died on its first API call.
 *
 * Pure and import-free on purpose, like epic-rollup.ts, so a plain node check
 * can exercise it without the database layer.
 */

/** The title `worker.py` registers the pool with. The data-driven marker. */
export const POOLED_TITLE = 'ephemeral worker';
/** The pool's naming convention, as a fallback when the title was edited away. */
export const POOLED_HANDLE = /^worker-\d{2,}$/i;

export interface PoolCandidate { handle: string; title?: string | null }

export function isPooledIdentity(a: PoolCandidate): boolean {
  return (a.title ?? '').trim().toLowerCase() === POOLED_TITLE || POOLED_HANDLE.test(a.handle);
}

export interface IdleCandidate extends PoolCandidate { last_seen_at: string | null }

/** Idle by the threshold: `days` null means never seen. */
export function isIdle(a: { last_seen_at: string | null }, days: number | null, now: number): boolean {
  if (days === null) return !a.last_seen_at;
  if (!a.last_seen_at) return true;
  return now - new Date(a.last_seen_at).getTime() > days * 86_400_000;
}

/**
 * What the maintenance panel may offer for deactivation: idle by the threshold
 * AND not a pooled identity. The pool is excluded here rather than styled in
 * the list, so "select all" cannot reach it either.
 */
export function maintenanceCandidates<T extends IdleCandidate>(agents: readonly T[], days: number | null, now: number): T[] {
  return agents.filter((a) => isIdle(a, days, now) && !isPooledIdentity(a));
}

/** How many idle agents the pool rule held back, for the panel's caption. */
export function pooledIdleCount(agents: readonly IdleCandidate[], days: number | null, now: number): number {
  return agents.filter((a) => isIdle(a, days, now) && isPooledIdentity(a)).length;
}
