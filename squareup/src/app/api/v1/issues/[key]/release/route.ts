import { body, fail, guard, isResponse, json } from '@/lib/api';
import { HttpError, releaseIssue } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const { force } = await body<{ force?: boolean }>(req);
  try {
    const r = await releaseIssue(key, ctx.actor.id, Boolean(force) && ctx.actor.is_admin);
    if (!r.ok) return fail(409, 'not_holder', 'That claim belongs to another actor. An admin can pass {"force":true}.');
    return json(r);
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
