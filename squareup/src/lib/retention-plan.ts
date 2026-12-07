/**
 * Retention planner: pure functions, NO IMPORTS (SQ-987 slice 2,
 * redeye_squareup#274).
 *
 * Same discipline as src/lib/audit-chain.ts: the correctness of a purge rests
 * on "is this row expired" and "is this row held" answering identically
 * everywhere they are asked, from the API route, from the nightly script, and
 * from scripts/retention-check.mjs's fixed vectors, with no database and no
 * bundler in the way of pinning that. src/lib/retention.ts is the impure
 * other half: it fetches policies/holds/the anchor from Postgres and calls
 * these functions to decide, per row, what to do.
 *
 * SCOPES.
 *
 * A retention_policies row is scoped 'tenant' (scope_key null, the whole
 * tenant), 'room', or 'project' (scope_key the room's or project's key).
 * `resolvePolicy` picks the MOST SPECIFIC match for a row: room beats
 * project beats tenant, and no match at all means "keep forever", same as an
 * explicit `days: null` policy. Retention is opt-in; nothing purges until
 * somebody configures it.
 *
 * A legal_holds row is scoped 'room', 'project', 'issue', or 'actor'.
 * `isHeld` blocks a row if ANY unreleased hold matches it on ANY of those
 * axes the row carries (a comment has an issue and, through the issue, a
 * project; a chat message has a room and maybe an issue; an audit row can
 * carry a room, a project, or neither). A hold always wins over a policy:
 * `isExpired` is never even asked once `isHeld` says yes (see
 * `planRow` below).
 *
 * AUDIT ROWS AND THE ANCHOR.
 *
 * Every other kind expires purely on age. Audit rows are a hash chain, and a
 * hash chain must stay VERIFIABLE FORWARD from whatever base an examiner
 * starts at: `scripts/audit-verify.mjs` walks seq in order, checking each
 * row's `prev_hash` against the row before it, so a gap anywhere in the
 * UNANCHORED tail (the rows after the last externally-attested point) is
 * indistinguishable from tampering. A gap in the already-anchored prefix is
 * not: the anchor itself is the external attestation of everything up to and
 * including it, so `audit-verify.mjs` can bridge straight from the anchor's
 * own stored hash and never has to touch the rows it covers again.
 *
 * That makes the sound direction the OPPOSITE of "never delete anything at
 * or before the anchor": retention may delete ONLY the old prefix at or
 * before an anchor whose own row is past the policy window, and must NEVER
 * delete anything after the tenant's current anchor, anchored or not,
 * because that tail has no external attestation to fall back on if a gap
 * opens in it.
 *
 * Concretely: `anchor` is `{seq, at}`, the tenant's current chain head
 * (`squareup.audit_chain_heads`, `at` being the ANCHORED ROW's own
 * timestamp, not when the anchor pass ran). A row is eligible only if
 * `anchor.at` is itself past the resolved policy's window (the anchor is
 * "old enough") AND `row.seq <= anchor.seq`: everything up to and including
 * the anchor is provably at least as old as the anchor's own row, since seq
 * is assigned in insertion order, so once the anchor qualifies the whole
 * prefix is expired "by construction" and no further per-row age check is
 * needed. `anchor` of `null` (nothing has ever been anchored for this
 * tenant), or an anchor whose own row is not yet old enough, means NOTHING
 * is purgeable this run, even a row whose own age would otherwise qualify:
 * without a qualifying anchor there is no attested base to bridge
 * `audit-verify.mjs` from, so nothing is provably safe to remove. Rows after
 * the anchor (`seq > anchor.seq`) are never touched, full stop, regardless
 * of age: that is the tail a future anchor has not vouched for yet.
 */

export type RetentionKind = 'messages' | 'comments' | 'attachments' | 'audit';
export type PolicyScopeType = 'tenant' | 'room' | 'project';
export type HoldScopeType = 'room' | 'project' | 'issue' | 'actor';

export interface RetentionPolicy {
  tenant: string;
  scope_type: PolicyScopeType;
  scope_key: string | null;
  kind: RetentionKind;
  /** null = keep forever. */
  days: number | null;
}

export interface LegalHold {
  tenant: string;
  scope_type: HoldScopeType;
  scope_key: string;
  /** null = currently in force. Non-null = released, and does not block. */
  released_at: string | Date | null;
}

/**
 * The tenant's current audit chain head (`squareup.audit_chain_heads`).
 * `at` is the ANCHORED ROW's own timestamp (stored on the head at anchor
 * time, src/lib/audit-anchor.ts), not `anchored_at` (when the anchor pass
 * ran): retention needs to know how old the anchored EVENT is, and reading
 * it off the head rather than re-fetching `squareup.audit_events` means this
 * still works once a prior purge has removed the row at `seq`.
 */
export interface AuditAnchor {
  seq: number;
  at: string | Date;
}

/**
 * The generic shape a purgeable row is judged against. Not every kind
 * populates every scope field: a chat message has room_key (and, if it
 * mirrors an issue, project_key/issue_key through it); a comment or
 * attachment has project_key/issue_key through its issue but no room_key; an
 * audit row can carry room_key/project_key directly and always carries seq.
 */
export interface RetentionRow {
  tenant: string;
  kind: RetentionKind;
  created_at: string | Date;
  room_key?: string | null;
  project_key?: string | null;
  issue_key?: string | null;
  actor_id?: string | null;
  /** audit kind only: this row's position in the tenant's hash chain. */
  seq?: number | null;
}

function toMillis(v: string | Date): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

/** Most specific policy for this row's tenant+kind: room > project > tenant. Null = keep forever. */
export function resolvePolicy(row: RetentionRow, policies: RetentionPolicy[]): RetentionPolicy | null {
  const forTenantKind = policies.filter((p) => p.tenant === row.tenant && p.kind === row.kind);
  if (row.room_key) {
    const hit = forTenantKind.find((p) => p.scope_type === 'room' && p.scope_key === row.room_key);
    if (hit) return hit;
  }
  if (row.project_key) {
    const hit = forTenantKind.find((p) => p.scope_type === 'project' && p.scope_key === row.project_key);
    if (hit) return hit;
  }
  const tenantHit = forTenantKind.find((p) => p.scope_type === 'tenant');
  return tenantHit ?? null;
}

/** True if ANY unreleased hold matches this row on any scope axis it carries. */
export function isHeld(row: RetentionRow, holds: LegalHold[]): boolean {
  return holds.some((h) => {
    if (h.released_at != null) return false;
    if (h.tenant !== row.tenant) return false;
    if (h.scope_type === 'room') return row.room_key != null && h.scope_key === row.room_key;
    if (h.scope_type === 'project') return row.project_key != null && h.scope_key === row.project_key;
    if (h.scope_type === 'issue') return row.issue_key != null && h.scope_key === row.issue_key;
    if (h.scope_type === 'actor') return row.actor_id != null && h.scope_key === row.actor_id;
    return false;
  });
}

/**
 * Age-only expiry against a resolved policy, for every kind except audit.
 *
 * For `row.kind === 'audit'`, `anchor` replaces the per-row age check
 * entirely (see the module doc): the row is expired only if an anchor
 * exists, the ANCHOR's own row (`anchor.at`) is itself past the resolved
 * policy's cutoff, and `row.seq <= anchor.seq`. `anchor` of `null`/
 * `undefined` (nothing anchored yet, or the caller omits it for a non-audit
 * row) means no audit row is ever expired.
 */
export function isExpired(
  row: RetentionRow,
  policy: RetentionPolicy | null,
  now: string | Date,
  anchor?: AuditAnchor | null
): boolean {
  if (!policy || policy.days == null) return false;
  const cutoffMs = toMillis(now) - policy.days * 24 * 60 * 60 * 1000;
  if (row.kind === 'audit') {
    if (!anchor) return false; // nothing anchored yet: no attested base to purge up to
    if (toMillis(anchor.at) >= cutoffMs) return false; // the anchor itself is not old enough: nothing is provably safe
    return row.seq != null && row.seq <= anchor.seq; // past policy "by construction": seq order tracks insertion order
  }
  return toMillis(row.created_at) < cutoffMs;
}

export interface PlanVerdict {
  expired: boolean;
  held: boolean;
  /** expired AND NOT held: the actual purge decision. */
  purge: boolean;
  policy: RetentionPolicy | null;
}

/** The one call a caller needs: resolve, hold-check, expire-check, in the right order (a hold is checked regardless of whether a policy would have expired the row, so the verdict always reports both independently). */
export function planRow(
  row: RetentionRow,
  policies: RetentionPolicy[],
  holds: LegalHold[],
  now: string | Date,
  anchor?: AuditAnchor | null
): PlanVerdict {
  const policy = resolvePolicy(row, policies);
  const held = isHeld(row, holds);
  const expired = isExpired(row, policy, now, anchor);
  return { expired, held, purge: expired && !held, policy };
}
