import { body, fail, guard, isResponse, json, requireCapability } from '@/lib/api';
import { q1 } from '@/lib/db';
import { getProject, listSprints, logEvent, sprintStats } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  const sprints = await listSprints(project.id);
  const withStats = await Promise.all(sprints.map(async (s) => ({ ...s, stats: await sprintStats(s.id) })));
  return json({ sprints: withStats });
}

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  const denied = requireCapability(ctx, 'project.manage', project.id);
  if (denied) return denied;

  const input = await body<{ name?: string; goal?: string; start_date?: string; end_date?: string }>(req);

  const next = (await q1<{ n: number }>(`select coalesce(max(seq),0) + 1 as n from squareup.sprints where project_id = $1`, [project.id]))!.n;
  const sprint = await q1(
    `insert into squareup.sprints (project_id, seq, name, goal, start_date, end_date)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [project.id, next, input.name ?? `${project.key} Sprint ${next}`, input.goal ?? null,
     input.start_date ?? null, input.end_date ?? null]);
  await logEvent({ project_id: project.id, actor_id: ctx.actor.id, kind: 'sprint.created', to_value: String(next) });
  return json({ sprint }, 201);
}
