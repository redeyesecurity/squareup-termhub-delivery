import { fail, guard, isResponse, json } from '@/lib/api';
import { q } from '@/lib/db';
import { logEvent } from '@/lib/model';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const rows = await q<{ id: string; name: string }>(
    `update squareup.api_keys set revoked_at = now()
      where id = $1 and revoked_at is null ${ctx.actor.is_admin ? '' : 'and actor_id = $2'}
      returning id, name`,
    ctx.actor.is_admin ? [id] : [id, ctx.actor.id]);
  if (!rows.length) return fail(404, 'key_not_found', 'No such active key for this actor.');
  await logEvent({ actor_id: ctx.actor.id, kind: 'api_key.revoked', to_value: rows[0].name });
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'apikey.revoke', objectType: 'api_key', objectId: id,
    detail: { name: rows[0].name },
  });
  return json({ revoked: id });
}
