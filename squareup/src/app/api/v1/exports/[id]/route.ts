import { fail, guard, isResponse, json } from '@/lib/api';
import { getExport } from '@/lib/exports';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** One export's status (SQ-987 slice 3, redeye_squareup#280). Admin only. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Reading an export needs an admin actor.');

  const { id } = await params;
  const tenant = new URL(req.url).searchParams.get('tenant')?.trim() || 'default';
  const exp = await getExport(tenant, id);
  if (!exp) return fail(404, 'export_not_found', `No export ${id}`);
  return json({ export: exp });
}
