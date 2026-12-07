/**
 * The query an issue's activity endpoint accepts (#368, SQ-1427 remainder).
 *
 * The endpoint returns the newest N events (#355). On a busy ticket that window
 * moves past the history somebody actually wants: CAVER-140's three September
 * `issue.sprint_changed` events are older than its newest 250. A kind filter
 * makes one field's history a single call on any ticket, and the pm_sidecar's
 * removal rule (ai-context#436) reads it that way.
 *
 * Pure and import-free, like gate-stage.ts and sprint-scope.ts, so
 * scripts/activity-query-check.mjs loads it with no database.
 */

/** The window when the caller does not ask, unchanged from #355. */
export const ACTIVITY_DEFAULT_LIMIT = 250;
/** The most one call returns. */
export const ACTIVITY_MAX_LIMIT = 1000;
/** How many kinds one call may filter on. */
export const ACTIVITY_MAX_KINDS = 20;

/** An event kind: `issue.sprint_changed`, `vcs.merged_off_default`, `chat.message`. */
const KIND_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/;

export type ActivityQuery =
  | { ok: true; kinds: string[] | null; limit: number }
  | { ok: false; message: string };

/**
 * `?kind=` may repeat or be comma-separated, so both
 * `?kind=a&kind=b` and `?kind=a,b` work. `?limit=` is clamped to 1..1000.
 * A malformed kind is refused rather than dropped: a filter that quietly
 * ignores a typo returns nothing and reads as "this never happened".
 */
export function parseActivityQuery(params: URLSearchParams): ActivityQuery {
  const kinds = params.getAll('kind')
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  const unique = [...new Set(kinds)];
  if (unique.length > ACTIVITY_MAX_KINDS) {
    return { ok: false, message: `At most ${ACTIVITY_MAX_KINDS} kinds per call.` };
  }
  const bad = unique.filter((k) => !KIND_RE.test(k));
  if (bad.length) {
    return { ok: false, message: `Not an event kind: ${bad.join(', ')}. Kinds look like issue.sprint_changed.` };
  }

  let limit = ACTIVITY_DEFAULT_LIMIT;
  const raw = params.get('limit');
  if (raw !== null && raw.trim() !== '') {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      return { ok: false, message: `limit must be a whole number from 1 to ${ACTIVITY_MAX_LIMIT}.` };
    }
    limit = Math.min(n, ACTIVITY_MAX_LIMIT);
  }
  return { ok: true, kinds: unique.length ? unique : null, limit };
}
