// Extensions required, not style: scripts/audit-anchor-run.mjs (SQ-987
// slice 1) imports this file directly and Node strips rather than compiles
// a script's imports (db.ts's own comment, SQ-809).
import { q, q1 } from './db.ts';
import { logger } from './logger.ts';
import { caverSyncEnabled } from './caver-sync-plan.ts';
import { runCaverCall, type CaverCall } from './caver-sync.ts';

/**
 * Anchoring the audit chain into Caver's Evidence Locker (SQ-987 slice 1,
 * redeye_squareup#272).
 *
 * `recordAudit` (audit.ts) proves a row was not EDITED after the fact: each
 * one's hash commits to the previous row's hash, so changing anything
 * upstream breaks every hash after it. What it cannot prove on its own is
 * that the WHOLE table was not replaced wholesale, since Postgres is the only
 * witness and Postgres is also what would have to be compromised to do that.
 * Anchoring deposits the current chain head, `{tenant, seq, hash, at}`, into
 * Caver's Evidence Locker on a cadence: an external, append-only record that
 * a wholesale rewrite would have to also rewrite, on a different system, to
 * go unnoticed.
 *
 * This reuses the deposit endpoint caver-evidence.ts already targets
 * (caver-go #4323: `POST /api/slam/{notables,incidents}/<id>/evidence`), but
 * NOT that module's bundle shape: a case's evidence bundle is `{source,
 * case, title, legal_hold, bundle}`, built for a legal-hold case record, and
 * an anchor is a much smaller, different fact (`{tenant, seq, hash, at}`)
 * about a different kind of object entirely. Sharing the wire endpoint and
 * not the body means this module builds its own `CaverCall` rather than
 * importing `buildEvidenceBundle`/`evidenceCall`.
 *
 * `SQUAREUP_AUDIT_ANCHOR_OBJECT` names the Caver object the anchor deposits
 * against, `incident:INC-1` or `notable:<id>`. When it is unset (or the
 * Caver sync envs are not configured), the anchor still runs: it is recorded
 * LOCALLY ONLY in `squareup.audit_chain_heads` with `locker_id`/`digest`
 * left null, and the result says so, rather than refusing to record a head
 * at all until a Caver integration exists.
 */

const ANCHOR_OBJECT_ENV = 'SQUAREUP_AUDIT_ANCHOR_OBJECT';

/** The deposit body Caver's evidence endpoint accepts, built from the chain head. Pure, so the check script pins it. */
export function anchorDepositBody(tenant: string, seq: number, hash: string, at: string): Record<string, unknown> {
  const base = (process.env.SQUAREUP_PUBLIC_URL ?? '').replace(/\/+$/, '');
  return {
    source: 'squareup',
    case: { key: `audit-chain:${tenant}`, ...(base ? { url: `${base}/admin/audit` } : {}) },
    title: `Audit chain anchor ${tenant} seq ${seq}`,
    legal_hold: false,
    bundle: { kind: 'audit_anchor', tenant, seq, hash, at },
  };
}

export interface AnchorResult {
  ok: boolean;
  tenant: string;
  seq?: number;
  hash?: string;
  at?: string;
  /** True only when the head also reached Caver's Evidence Locker. */
  deposited: boolean;
  locker_id?: string | null;
  digest?: string | null;
  reason?: 'no_events' | 'not_configured' | 'error';
  detail?: string;
}

function parseAnchorObject(raw: string | undefined): { kind: 'notables' | 'incidents'; id: string } | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const i = v.indexOf(':');
  if (i < 0) return null;
  const type = v.slice(0, i).trim().toLowerCase();
  const id = v.slice(i + 1).trim();
  if (!id) return null;
  if (type === 'incident' || type === 'incidents') return { kind: 'incidents', id };
  if (type === 'notable' || type === 'notables') return { kind: 'notables', id };
  return null;
}

/** `SQUAREUP_AUDIT_ANCHOR_OBJECT` and the Caver sync envs are two separate gates, both required to deposit. */
export function anchorDepositConfigured(): boolean {
  return parseAnchorObject(process.env[ANCHOR_OBJECT_ENV]) !== null && caverSyncEnabled();
}

// `at` is the anchored audit_events row's own timestamp, not when this
// anchor pass ran (that is `anchored_at`, set to now() below, a different
// and looser value). Retention's purge (SQ-987 slice 2, redeye_squareup#274,
// src/lib/retention-plan.ts) reads it to decide whether this anchor is old
// enough to authorise deleting the audit prefix up to and including it, and
// needs it stored here rather than re-read from audit_events, which a prior
// purge may have already removed the row from.
async function recordHeadLocally(tenant: string, seq: number, hash: string, at: string): Promise<void> {
  await q(
    `insert into squareup.audit_chain_heads (tenant, seq, hash, at, anchored_at, locker_id, digest)
     values ($1,$2,$3,$4, now(), null, null)
     on conflict (tenant) do update
       set seq = excluded.seq, hash = excluded.hash, at = excluded.at, anchored_at = now(), locker_id = null, digest = null`,
    [tenant, seq, hash, at]
  );
}

async function recordHeadDeposited(tenant: string, seq: number, hash: string, at: string, lockerId: string, digest: string): Promise<void> {
  await q(
    `insert into squareup.audit_chain_heads (tenant, seq, hash, at, anchored_at, locker_id, digest)
     values ($1,$2,$3,$4, now(), $5, $6)
     on conflict (tenant) do update
       set seq = excluded.seq, hash = excluded.hash, at = excluded.at, anchored_at = now(), locker_id = excluded.locker_id, digest = excluded.digest`,
    [tenant, seq, hash, at, lockerId, digest]
  );
}

/**
 * Anchor one tenant's current chain head. Never throws: every failure comes
 * back as `{ok: false, reason, detail}` for the caller (the route, or the
 * scheduled script) to log and, per the route, to also `recordAudit` about.
 */
export async function anchorTenant(tenant: string): Promise<AnchorResult> {
  const last = await q1<{ seq: string; hash: string; at: string }>(
    `select seq, hash, at::text as at from squareup.audit_events where tenant = $1 order by seq desc limit 1`,
    [tenant]
  );
  if (!last) {
    return { ok: false, tenant, deposited: false, reason: 'no_events', detail: `no audit_events for tenant ${tenant} yet` };
  }
  const seq = Number(last.seq);
  const hash = last.hash;
  const at = last.at;

  const target = parseAnchorObject(process.env[ANCHOR_OBJECT_ENV]);
  if (!target || !caverSyncEnabled()) {
    try {
      await recordHeadLocally(tenant, seq, hash, at);
    } catch (err) {
      return { ok: false, tenant, seq, hash, at, deposited: false, reason: 'error', detail: (err as Error).message };
    }
    logger.info('audit.anchor_local_only',
      `anchored tenant ${tenant} at seq ${seq} locally only: set ${ANCHOR_OBJECT_ENV} and the Caver sync envs to deposit into the Evidence Locker`,
      { tenant, seq });
    return { ok: true, tenant, seq, hash, at, deposited: false, reason: 'not_configured' };
  }

  const call: CaverCall = {
    method: 'POST',
    path: `/api/slam/${target.kind}/${encodeURIComponent(target.id)}/evidence`,
    // Deterministic body, same reasoning as evidenceCall/buildEvidenceBundle:
    // a retry of the SAME head must produce the SAME idempotency key so it
    // replays rather than deposits twice.
    // Caver's deposit endpoint (caver-go #4369) requires source, case.key and
    // a bundle; the anchor is a synthetic case keyed by the chain (#277).
    body: anchorDepositBody(tenant, seq, hash, at),
    idempotencyKey: `sq-audit-anchor-${tenant}-${seq}`,
  };

  try {
    const res = await runCaverCall(call);
    if (res.status < 200 || res.status >= 300) throw new Error(`caver responded ${res.status}`);
    const b = res.body as { locker_id?: unknown; digest?: unknown } | null;
    if (!b || typeof b.locker_id !== 'string' || typeof b.digest !== 'string') {
      throw new Error('caver evidence response missing locker_id/digest');
    }
    await recordHeadDeposited(tenant, seq, hash, at, b.locker_id, b.digest);
    return { ok: true, tenant, seq, hash, at, deposited: true, locker_id: b.locker_id, digest: b.digest };
  } catch (err) {
    logger.error('audit.anchor_failed', `anchor deposit for tenant ${tenant} at seq ${seq} failed: ${(err as Error).message}`, { tenant, seq });
    return { ok: false, tenant, seq, hash, at, deposited: false, reason: 'error', detail: (err as Error).message };
  }
}

export { ANCHOR_OBJECT_ENV };
