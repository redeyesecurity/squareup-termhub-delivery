import { tx } from './db';
import { recordAudit, type AuditCtx } from './audit';
import { findStatus, statusDeleteRefusal, type StatusDeleteRefusal } from './status-delete';

export type RemoveStatusResult =
  | { ok: true; status: { id: string; name: string; category: string } }
  | { ok: false; refusal: StatusDeleteRefusal };

/**
 * Remove one status from a project (#460). The route and the settings page
 * both call this, so the rule and the audit row cannot drift apart.
 *
 * The statuses are locked and the ticket counts read in the same transaction,
 * and the FK on issues.status_id is the last backstop: a ticket created into
 * the status between the count and the delete fails the delete (23503) and is
 * reported as `status_in_use` like any other.
 */
export async function removeProjectStatus(
  project: { id: string; key: string },
  ref: string,
  audit: AuditCtx,
): Promise<RemoveStatusResult> {
  let result: RemoveStatusResult;
  try {
    result = await tx(async (c): Promise<RemoveStatusResult> => {
      const statuses = await c.q<{ id: string; name: string; category: string; is_default: boolean }>(
        `select id, name, category, is_default from squareup.statuses where project_id = $1 order by position, name for update`, [project.id]);
      const counts = await c.q<{ status_id: string; n: number }>(
        `select status_id, count(*)::int as n from squareup.issues where project_id = $1 group by status_id`, [project.id]);
      const byId = new Map(counts.map((r) => [r.status_id, r.n]));
      const refusal = statusDeleteRefusal(statuses, ref, (id) => byId.get(id) ?? 0);
      if (refusal) return { ok: false, refusal };
      const status = findStatus(statuses, ref)!;
      await c.q(`delete from squareup.statuses where id = $1`, [status.id]);
      // A removed default hands the flag to the next status of its category, or
      // new tickets would start in whatever sorts first.
      if (status.is_default) {
        const next = statuses.find((s) => s.id !== status.id && s.category === status.category);
        if (next) await c.q(`update squareup.statuses set is_default = true where id = $1`, [next.id]);
      }
      return { ok: true, status: { id: status.id, name: status.name, category: status.category } };
    });
  } catch (e) {
    if ((e as { code?: string }).code === '23503') {
      return { ok: false, refusal: { http: 409, code: 'status_in_use', message: 'A ticket was just moved into this status. Move it out first.' } };
    }
    throw e;
  }
  if (result.ok) {
    await recordAudit(audit, {
      action: 'project.status_removed', objectType: 'status', objectId: result.status.id, projectKey: project.key,
      detail: { name: result.status.name, category: result.status.category },
    });
  }
  return result;
}
