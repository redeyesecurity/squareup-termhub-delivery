import { body, fail, guard, isResponse, json, requireCapability } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { getProject, logEvent } from '@/lib/model';
import { isRole, ROLES } from '@/lib/rbac';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Project membership. Only consulted for guests: a `full` actor sees every
 * project regardless, which is the fleet's behaviour and stays unchanged.
 */
export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);

  const members = await q(
    `select a.handle, a.display_name, a.kind, a.access, a.avatar_hue, m.added_at,
            m.project_role as role, b.handle as added_by
       from squareup.project_members m
       join squareup.actors a on a.id = m.actor_id
       left join squareup.actors b on b.id = m.added_by
      where m.project_id = $1 order by a.kind, lower(a.handle)`, [project.id]);
  return json({ project: project.key, members });
}

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  // An owner runs their own project's membership; it is not reserved to admins.
  const denied = requireCapability(ctx, 'project.members', project.id);
  if (denied) return denied;

  const { handle, role } = await body<{ handle?: string; role?: string }>(req);
  if (!handle) return fail(400, 'invalid_request', '`handle` is required.');
  if (role !== undefined && !isRole(role)) {
    return fail(400, 'invalid_role', `role must be one of ${ROLES.join(', ')}.`);
  }
  const target = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target) return fail(404, 'actor_not_found', `No actor ${handle}`);

  await q(
    `insert into squareup.project_members (project_id, actor_id, project_role, added_by)
     values ($1,$2,coalesce($3,'contributor')::squareup.project_role,$4)
     on conflict (project_id, actor_id) do update
       set project_role = coalesce(excluded.project_role, squareup.project_members.project_role)`,
    [project.id, target.id, role ?? null, ctx.actor.id]);
  await logEvent({ project_id: project.id, actor_id: ctx.actor.id, kind: 'project.member_added', to_value: handle });
  return json({ project: project.key, handle, added: true }, 201);
}

export async function DELETE(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  const denied = requireCapability(ctx, 'project.members', project.id);
  if (denied) return denied;
  const handle = new URL(req.url).searchParams.get('handle');
  if (!handle) return fail(400, 'invalid_request', '`handle` query parameter is required.');
  await q(
    `delete from squareup.project_members m
      using squareup.projects p, squareup.actors a
      where m.project_id = p.id and m.actor_id = a.id
        and upper(p.key) = upper($1) and lower(a.handle) = lower($2)`, [key, handle]);
  return json({ project: key.toUpperCase(), handle, removed: true });
}
