import { guard, isResponse, json } from '@/lib/api';
import { q } from '@/lib/db';
import { projectIdList } from '@/lib/access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The Caver tap. Every mutation is already a row here; a shipper polls
 * `?since=<id>` and writes the batch into a `dev_workflow` index, which makes
 * SquareUP a Caver data source and a customer-zero demo (ai-context#117).
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const u = new URL(req.url);
  const since = Number(u.searchParams.get('since') ?? 0);
  const limit = Math.min(Number(u.searchParams.get('limit') ?? 200), 1000);
  // The Caver tap is a full history of everything that happened, so it is the
  // single most valuable thing to forget to scope. The access probe caught this
  // one leaking 25 events after every other surface was already filtered.
  const visible = projectIdList(ctx.scope);
  if (visible !== null && !visible.length) return json({ events: [], cursor: since, count: 0 });
  const params: unknown[] = [since, limit];
  let scoped = '';
  if (visible !== null) {
    params.push(visible);
    // A guest also sees no project-less events: those are global acts (an actor
    // registered, a key was minted) and none of a guest's business.
    scoped = `and e.project_id = any($${params.length}::uuid[])`;
  }
  const events = await q(
    `select e.id, e.kind, e.field, e.from_value, e.to_value, e.payload, e.created_at,
            a.handle as actor_handle, a.kind as actor_kind,
            i.key as issue_key, i.type as issue_type, p.key as project_key
       from squareup.events e
       left join squareup.actors a on a.id = e.actor_id
       left join squareup.issues i on i.id = e.issue_id
       left join squareup.projects p on p.id = e.project_id
      where e.id > $1 ${scoped} order by e.id limit $2`, params);
  const last = events.length ? Number((events[events.length - 1] as { id: number }).id) : since;
  return json({ events, cursor: last, count: events.length });
}
