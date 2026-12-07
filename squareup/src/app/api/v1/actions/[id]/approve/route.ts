import { body, fail, guard, isResponse, json } from '@/lib/api';
import { HttpError } from '@/lib/model';
import { decideAction } from '@/lib/pending-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `POST /api/v1/actions/{id}/approve` (SQ-1001)
 *
 * A human approves a pending consequential action. Refused for an agent
 * (not_authorized_to_decide) and for the requester (cannot_self_approve). The
 * write is a compare-and-set, so a decided or expired action cannot be approve'd.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const input = await body<{ note?: string }>(req).catch(() => ({} as { note?: string }));
  try {
    const action = await decideAction(
      id,
      { id: ctx.actor.id, kind: ctx.actor.kind, handle: ctx.actor.handle },
      true,
      input.note ?? null,
    );
    return json({ action });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
