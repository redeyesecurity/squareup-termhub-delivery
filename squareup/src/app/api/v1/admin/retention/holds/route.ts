import { fail, guard, isResponse, json } from '@/lib/api';
import { AuditUnavailableError, auditCtx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { listHolds, placeHold, releaseHold, type HoldInput } from '@/lib/retention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Legal holds (SQ-987 slice 2, redeye_squareup#274). Admin only. A hold
 * placed here blocks purge for its scope regardless of any retention
 * policy; releasing one never deletes the row, it only marks it released so
 * the hold's own history stays part of the record.
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Reading legal holds needs an admin actor.');

  const url = new URL(req.url);
  const tenant = url.searchParams.get('tenant')?.trim() || 'default';
  const activeOnly = url.searchParams.get('active') === '1';
  const holds = await listHolds(tenant, activeOnly);
  return json({ holds });
}

export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Placing a legal hold needs an admin actor.');

  const body = await req.json().catch(() => null) as (Partial<HoldInput> & { tenant?: string }) | null;
  if (!body?.scope_type || !body.scope_key || !body.reason) {
    return fail(400, 'bad_request', 'Body must be {"scope_type", "scope_key", "reason"}.');
  }
  const tenant = body.tenant?.trim() || 'default';

  try {
    const hold = await placeHold(
      auditCtx(req, ctx.actor, { requestId: currentRequestId() }),
      ctx.actor.id,
      tenant,
      { scope_type: body.scope_type, scope_key: body.scope_key, reason: body.reason }
    );
    return json({ hold }, 201);
  } catch (err) {
    if (err instanceof AuditUnavailableError) return fail(err.status, err.code, err.message);
    return fail(400, 'bad_request', (err as Error).message);
  }
}

/** Releases (never deletes) the hold row named by `id`, with a reason. */
export async function DELETE(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Releasing a legal hold needs an admin actor.');

  const body = await req.json().catch(() => null) as { id?: string; reason?: string; tenant?: string } | null;
  if (!body?.id || !body.reason) {
    return fail(400, 'bad_request', 'Body must be {"id", "reason"}.');
  }
  const tenant = body.tenant?.trim() || 'default';

  try {
    const hold = await releaseHold(
      auditCtx(req, ctx.actor, { requestId: currentRequestId() }),
      ctx.actor.id,
      tenant,
      body.id,
      body.reason
    );
    if (!hold) return fail(404, 'not_found', 'No active hold with that id for this tenant.');
    return json({ hold });
  } catch (err) {
    if (err instanceof AuditUnavailableError) return fail(err.status, err.code, err.message);
    return fail(400, 'bad_request', (err as Error).message);
  }
}
