import { fail, guard, isResponse, json } from '@/lib/api';
import { getPendingAction } from '@/lib/pending-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** `GET /api/v1/actions/{id}` (SQ-1001): read one action, for the requester to poll. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const action = await getPendingAction(id);
  if (!action) return fail(404, 'action_not_found', `No pending action ${id}`);
  return json({ action });
}
