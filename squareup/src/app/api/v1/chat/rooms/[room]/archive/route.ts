import { body, fail, guard, isResponse, json } from '@/lib/api';
import { archiveRoom } from '@/lib/archive';
import { HttpError } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Archive a room into an issue and freeze it. Admin only: rooms carry no role
 * model, and this is the one room action that produces a durable copy.
 * `{"project": "SQ", "title": "optional"}`.
 */
export async function POST(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Archiving a room needs an admin actor.');
  const { room } = await params;
  const input = await body<{ project?: string; title?: string }>(req);
  if (!input.project) return fail(400, 'invalid_request', '`project` is required: the archive issue has to live somewhere.');
  try {
    const result = await archiveRoom({ roomKey: room, projectKey: input.project, actorId: ctx.actor.id, scope: ctx.scope, title: input.title ?? null });
    return json({ archived: room, issue: result.issueKey, ...result }, 201);
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
