import { fail, guard, isResponse, json } from '@/lib/api';
import { anchorTenant } from '@/lib/audit-anchor';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Anchor the audit chain's current head into Caver's Evidence Locker
 * (SQ-987 slice 1, redeye_squareup#272). Admin only: this is a Caver-facing
 * write with its own audit weight, not a read any actor should trigger.
 *
 * Same call a scheduled cadence makes (see scripts/audit-anchor-run.mjs and
 * docs/AUDIT.md), exposed here so an operator can anchor on demand, e.g.
 * right after a security incident, without waiting for the hourly pass.
 */
export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Anchoring the audit chain needs an admin actor.');

  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const tenant = typeof (body as { tenant?: unknown }).tenant === 'string' && (body as { tenant: string }).tenant.trim()
    ? (body as { tenant: string }).tenant.trim()
    : 'default';

  const result = await anchorTenant(tenant);

  // The anchor writes its own audit row: an anchor is itself a consequential
  // action (it is what a customer or an examiner checks the chain against),
  // and it should be answerable the same way every other action here is.
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'audit.anchor',
    objectType: 'audit_chain_head',
    objectId: tenant,
    detail: {
      ok: result.ok,
      seq: result.seq ?? null,
      hash: result.hash ?? null,
      deposited: result.deposited,
      locker_id: result.locker_id ?? null,
      reason: result.reason ?? null,
    },
  });

  if (!result.ok) {
    return fail(result.reason === 'no_events' ? 404 : 502, result.reason === 'no_events' ? 'no_audit_events' : 'anchor_failed',
      result.detail ?? 'Could not anchor the audit chain.', { tenant });
  }
  return json({ anchor: result });
}
