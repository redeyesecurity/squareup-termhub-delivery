import { body, fail, guard, isResponse, json, requireCapability } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { getProject, listSprints, projectStatuses } from '@/lib/model';
import { isProjectTimezone, PROJECT_TIMEZONE_DEFAULT } from '@/lib/timezone';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  const [statuses, sprints, labels, components, counts] = await Promise.all([
    projectStatuses(project.id),
    listSprints(project.id),
    q(`select * from squareup.labels where project_id = $1 order by name`, [project.id]),
    q(`select * from squareup.components where project_id = $1 order by name`, [project.id]),
    q1(`select count(*)::int as total,
               count(*) filter (where s.category = 'done')::int as done,
               count(*) filter (where i.claim_actor_id is not null)::int as claimed
          from squareup.issues i join squareup.statuses s on s.id = i.status_id
         where i.project_id = $1`, [project.id]),
  ]);
  return json({ project, statuses, sprints, labels, components, counts });
}

export async function PATCH(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const existing = await getProject(key, ctx.scope);
  if (!existing) return fail(404, 'project_not_found', `No project ${key}`);
  const denied = requireCapability(ctx, 'project.settings', existing.id);
  if (denied) return denied;

  const patch = await body<{
    name?: string; description?: string; hue?: number; archived?: boolean; timezone?: string;
  }>(req);
  // Refused at the boundary rather than stored and discovered later (#195,
  // SQ-1422). `timezone` goes into `AT TIME ZONE` in the burndown window, and
  // Postgres RAISES on a name it does not recognise, so an unchecked value here
  // is a 500 on the sprint page for whoever opens it next, with nothing to
  // connect it to this call. The accepted set is the canonical IANA list plus
  // UTC, which is a strict subset of what this server knows.
  if (patch.timezone !== undefined && !isProjectTimezone(patch.timezone)) {
    return fail(400, 'invalid_timezone',
      `timezone must be an IANA zone name such as America/Chicago, or ${PROJECT_TIMEZONE_DEFAULT}.`);
  }
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const f of ['name', 'description', 'hue', 'archived', 'timezone'] as const) {
    if (patch[f] !== undefined) { vals.push(patch[f]); sets.push(`${f} = $${vals.length}`); }
  }
  if (!sets.length) return fail(400, 'invalid_request', 'Nothing to update.');
  vals.push(key);
  const project = await q1(`update squareup.projects set ${sets.join(', ')} where upper(key) = upper($${vals.length}) returning *`, vals);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  return json({ project });
}
