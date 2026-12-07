import { fail, guard, isResponse, json, requireCapability } from '@/lib/api';
import { auditCtx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { getProject } from '@/lib/model';
import { removeProjectStatus } from '@/lib/status-remove';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Next may hand the segment over decoded or not; a stray `%` in a status name must not throw. */
function safeDecode(v: string): string {
  try { return decodeURIComponent(v); } catch { return v; }
}

/**
 * Remove a status by id or name (#460). Same authority as adding one
 * (`project.manage`: maintainer, owner, and admins who are always owner), and
 * refused with 409 while any ticket, closed or archived included, holds the
 * status (`status_in_use`, with `tickets`), or when it is the last status of a
 * category the workflow needs (`last_in_category`). Audited as
 * `project.status_removed`.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ key: string; ref: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key, ref } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  const denied = requireCapability(ctx, 'project.manage', project.id);
  if (denied) return denied;

  const result = await removeProjectStatus(
    { id: project.id, key: project.key },
    safeDecode(ref),
    auditCtx(req, ctx.actor, { requestId: currentRequestId() }),
  );
  if (!result.ok) {
    const r = result.refusal;
    return fail(r.http, r.code, r.message,
      r.tickets !== undefined ? { tickets: r.tickets } : r.category ? { category: r.category } : undefined);
  }
  return json({ removed: true, status: result.status });
}
