import { body, fail, guard, isResponse, json, requireCapability } from '@/lib/api';
import { q1 } from '@/lib/db';
import { getProject, projectStatuses } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  return json({ statuses: await projectStatuses(project.id) });
}

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);
  const denied = requireCapability(ctx, 'project.manage', project.id);
  if (denied) return denied;

  const input = await body<{ name?: string; category?: string; position?: number; color?: string }>(req);
  if (!input.name || !input.category) return fail(400, 'invalid_request', '`name` and `category` (todo|in_progress|done) are required.');
  const status = await q1(
    `insert into squareup.statuses (project_id, name, category, position, color)
     values ($1,$2,$3,coalesce($4, (select coalesce(max(position),0)+1 from squareup.statuses where project_id=$1)),coalesce($5,'#7A8AA8'))
     returning *`,
    [project.id, input.name, input.category, input.position ?? null, input.color ?? null]);
  return json({ status }, 201);
}
