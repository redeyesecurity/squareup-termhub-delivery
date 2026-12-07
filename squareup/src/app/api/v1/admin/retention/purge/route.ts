import { fail, guard, isResponse, json } from '@/lib/api';
import { auditCtx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { runPurge } from '@/lib/retention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Run a retention purge pass on demand (SQ-987 slice 2, redeye_squareup#274).
 * Same call `scripts/retention-purge.mjs` makes on a schedule; exposed here
 * so an operator can dry-run or force a pass without waiting for the nightly
 * step. Admin only: this deletes rows.
 */
export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Running a retention purge needs an admin actor.');

  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const dryRun = (body as { dry_run?: unknown }).dry_run !== false; // default true: purging is a deliberate opt-out, not an accidental default
  const tenant = typeof (body as { tenant?: unknown }).tenant === 'string' && (body as { tenant: string }).tenant.trim()
    ? (body as { tenant: string }).tenant.trim()
    : 'default';
  const capRaw = (body as { cap?: unknown }).cap;
  const cap = typeof capRaw === 'number' && Number.isInteger(capRaw) && capRaw > 0 ? capRaw : undefined;

  const result = await runPurge(
    auditCtx(req, ctx.actor, { requestId: currentRequestId() }),
    { tenant, dryRun, cap }
  );
  return json({ purge: result });
}
