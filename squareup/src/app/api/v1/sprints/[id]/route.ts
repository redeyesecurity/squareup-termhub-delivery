import { body, fail, guard, isResponse, json } from '@/lib/api';
import { retroGate } from '@/lib/sprint-retro';
import { q, q1 } from '@/lib/db';
import { listIssues, orgSprintStats, setSprintRetro, sprintRetroGate, sprintRetroStats, sprintStats } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const sprint = await q1<{ id: string; project_id: string | null; retro_stats?: unknown }>(`select * from squareup.sprints where id = $1`, [id]);
  if (!sprint) return fail(404, 'sprint_not_found', 'No such sprint.');
  // An org sprint (#270) has no project: its members are issues carrying
  // org_sprint_id, across every project, so it counts and lists on that column.
  if (sprint.project_id === null) {
    const { stats: retro_stats, source: retro_source } = await sprintRetroStats(sprint);
    return json({
      sprint,
      is_org: true,
      stats: await orgSprintStats(id),
      retro_stats,
      retro_source,
      issues: await listIssues({ scope: ctx.scope, orgSprint: id, limit: 1000 }),
    });
  }
  const project = await q1<{ key: string }>(`select key from squareup.projects where id = $1`, [sprint.project_id]);
  // The retro numbers ride along rather than needing a second call, because the
  // question "how did that sprint go" is one question (#124). `source` says
  // whether they are the snapshot taken at completion or computed just now.
  const { stats: retro_stats, source: retro_source } = await sprintRetroStats(sprint);
  return json({
    sprint,
    stats: await sprintStats(id),
    retro_stats,
    retro_source,
    issues: await listIssues({ scope: ctx.scope,  project: project?.key, sprint: id, limit: 500 }),
  });
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const patch = await body<{ name?: string; goal?: string; start_date?: string; end_date?: string; state?: string; retro?: string | null }>(req);
  // Setting `state: completed` here is a completion path too, so it meets the
  // same retro gate (#414, SQ-1812). It is checked BEFORE the retro write below
  // and against the stored retro unless this same body carries a new one, so a
  // single PATCH that writes a real retro and completes is allowed, and one
  // that clears the retro and completes is not. No override on this door: an
  // admin who needs one uses POST /sprints/{id}/complete, which records it.
  if (patch.state === 'completed') {
    const current = await q1<{ state: string }>(`select state from squareup.sprints where id = $1`, [id]);
    if (!current) return fail(404, 'sprint_not_found', 'No such sprint.');
    if (current.state !== 'completed') {
      const gate = patch.retro !== undefined
        ? retroGate({ retro: patch.retro, actor: ctx.actor, overrideReason: null })
        : await sprintRetroGate(id, ctx.actor, null);
      if (gate && gate.kind === 'refuse') return fail(409, gate.code, gate.message, { gaps: gate.gaps });
    }
  }
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const f of ['name', 'goal', 'start_date', 'end_date', 'state'] as const) {
    if (patch[f] !== undefined) { vals.push(patch[f]); sets.push(`${f} = $${vals.length}`); }
  }
  // `retro` is accepted here as well as on /retro, and both go through
  // setSprintRetro (#124). One implementation, because the author stamp and the
  // "blank clears it" rule are exactly the kind of detail a second copy gets
  // subtly wrong and nobody notices until a retro has no author.
  if (patch.retro !== undefined) {
    const written = await setSprintRetro(id, patch.retro, ctx.actor.id);
    if (!written) return fail(404, 'sprint_not_found', 'No such sprint.');
    if (!sets.length) return json({ sprint: written });
  }
  if (!sets.length) return fail(400, 'invalid_request', 'Nothing to update.');
  vals.push(id);
  const sprint = await q1(`update squareup.sprints set ${sets.join(', ')} where id = $${vals.length} returning *`, vals);
  if (!sprint) return fail(404, 'sprint_not_found', 'No such sprint.');
  return json({ sprint });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  await q(`update squareup.issues set sprint_id = null where sprint_id = $1`, [id]);
  const rows = await q(`delete from squareup.sprints where id = $1 returning id`, [id]);
  return rows.length ? json({ deleted: id }) : fail(404, 'sprint_not_found', 'No such sprint.');
}
