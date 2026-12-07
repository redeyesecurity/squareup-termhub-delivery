import { fail, guard, isResponse, json } from '@/lib/api';
import { AuditUnavailableError, auditCtx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { createExport, listExports } from '@/lib/exports';
import type { ExportScope } from '@/lib/export-plan';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * eDiscovery/FOIA export bundles (SQ-987 slice 3, redeye_squareup#280).
 * Admin only: an export is a scoped copy of tenant data leaving the app as
 * a downloadable file, not a read any actor should trigger.
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Listing exports needs an admin actor.');

  const tenant = new URL(req.url).searchParams.get('tenant')?.trim() || 'default';
  const exports = await listExports(tenant);
  return json({ exports });
}

/**
 * `{"scope": {...}, "caver_case": "incident:INC-1" | "notable:<id>" | null}`.
 * Returns the export row: `status: "done"` when small enough to run inline
 * (src/lib/export-plan.ts decideMode), otherwise `status: "queued"` for
 * `scripts/exports-run.mjs` to pick up.
 */
export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Requesting an export needs an admin actor.');

  const body = await req.json().catch(() => null) as { scope?: ExportScope; caver_case?: string | null; tenant?: string } | null;
  if (!body || typeof body.scope !== 'object' || body.scope === null) {
    return fail(400, 'bad_request', 'Body must be {"scope": {...}, "caver_case"?: "incident:<id>"|"notable:<id>"}.');
  }
  const tenant = body.tenant?.trim() || 'default';

  try {
    const exp = await createExport(
      auditCtx(req, ctx.actor, { requestId: currentRequestId(), tenant }),
      ctx.actor.id,
      tenant,
      { scope: body.scope, caver_case: body.caver_case ?? null }
    );
    return json({ export: exp }, exp.status === 'done' || exp.status === 'failed' ? 200 : 202);
  } catch (err) {
    if (err instanceof AuditUnavailableError) return fail(err.status, err.code, err.message);
    return fail(400, 'bad_request', (err as Error).message);
  }
}
