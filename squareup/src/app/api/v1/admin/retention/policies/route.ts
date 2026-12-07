import { fail, guard, isResponse, json } from '@/lib/api';
import { AuditUnavailableError, auditCtx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { listPolicies, upsertPolicies, type PolicyInput } from '@/lib/retention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Retention policies (SQ-987 slice 2, redeye_squareup#274). Admin only: this
 * decides what gets deleted, not something any actor should tune.
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Reading retention policies needs an admin actor.');

  const tenant = new URL(req.url).searchParams.get('tenant')?.trim() || 'default';
  const policies = await listPolicies(tenant);
  return json({ policies });
}

/**
 * Upserts the whole list in one call (unique on tenant+scope+kind, so a
 * repeat call is idempotent). `src/lib/retention.ts`'s `upsertPolicies`
 * records its own `retention.policy.update` audit row, one per call.
 */
export async function PUT(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Editing retention policies needs an admin actor.');

  const body = await req.json().catch(() => null) as { tenant?: string; policies?: PolicyInput[] } | null;
  if (!body || !Array.isArray(body.policies)) {
    return fail(400, 'bad_request', 'Body must be {"policies": [{scope_type, scope_key, kind, days}, ...]}.');
  }
  const tenant = body.tenant?.trim() || 'default';

  try {
    const policies = await upsertPolicies(
      auditCtx(req, ctx.actor, { requestId: currentRequestId() }),
      ctx.actor.id,
      tenant,
      body.policies
    );
    return json({ policies });
  } catch (err) {
    if (err instanceof AuditUnavailableError) return fail(err.status, err.code, err.message);
    return fail(400, 'bad_request', (err as Error).message);
  }
}
