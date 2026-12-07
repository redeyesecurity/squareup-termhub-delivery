import { body, fail, guard, isResponse, issueContext, json, requireCapability } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';
import { isRole, ROLES } from '@/lib/rbac';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A role on ONE epic and everything under it, without the rest of the project.
 *
 * For "help me with this body of work" rather than "here are the keys". Granting
 * one admits the project to what the actor can reach, narrowed to that epic's
 * own issues, so somebody can own a workstream without seeing the neighbouring
 * ones.
 */
export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);

  const grants = await q(
    `select a.handle, a.display_name, a.kind, a.access, g.project_role as role, g.granted_at,
            b.handle as granted_by
       from squareup.issue_grants g
       join squareup.actors a on a.id = g.actor_id
       left join squareup.actors b on b.id = g.granted_by
      where g.issue_id = $1 order by lower(a.handle)`, [issue.id]);
  return json({ issue: key.toUpperCase(), grants });
}

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  // Handing out access to part of a project is still handing out access.
  const denied = requireCapability(ctx, 'project.members', issue.project_id, issue.epic_id);
  if (denied) return denied;

  const { handle, role } = await body<{ handle?: string; role?: string }>(req);
  if (!handle) return fail(400, 'invalid_request', '`handle` is required.');
  if (role !== undefined && !isRole(role)) {
    return fail(400, 'invalid_role', `role must be one of ${ROLES.join(', ')}.`);
  }

  const isEpic = await q1<{ type: string }>(`select type from squareup.issues where id = $1`, [issue.id]);
  if (isEpic?.type !== 'epic') {
    return fail(400, 'not_an_epic',
      'Grants attach to an epic, because an epic is the unit that has things under it. For a single issue, grant the project instead.');
  }

  const target = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target) return fail(404, 'actor_not_found', `No actor ${handle}`);

  await q(
    `insert into squareup.issue_grants (issue_id, actor_id, project_role, granted_by)
     values ($1,$2,coalesce($3,'contributor')::squareup.project_role,$4)
     on conflict (issue_id, actor_id) do update set project_role = excluded.project_role`,
    [issue.id, target.id, role ?? null, ctx.actor.id]);
  await logEvent({
    issue_id: issue.id, project_id: issue.project_id, actor_id: ctx.actor.id,
    kind: 'issue.granted', to_value: handle, payload: { role: role ?? 'contributor' },
  });
  return json({ issue: key.toUpperCase(), handle, role: role ?? 'contributor' }, 201);
}

export async function DELETE(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const denied = requireCapability(ctx, 'project.members', issue.project_id, issue.epic_id);
  if (denied) return denied;

  const handle = new URL(req.url).searchParams.get('handle');
  if (!handle) return fail(400, 'invalid_request', '`handle` query parameter is required.');
  await q(
    `delete from squareup.issue_grants g using squareup.actors a
      where g.actor_id = a.id and g.issue_id = $1 and lower(a.handle) = lower($2)`, [issue.id, handle]);
  return json({ issue: key.toUpperCase(), handle, removed: true });
}
