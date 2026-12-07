import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q } from '@/lib/db';
import { createProject, listProjects } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const includeArchived = new URL(req.url).searchParams.get('archived') === 'true';
  const projects = await listProjects(ctx.scope, includeArchived);
  const counts = await q<{ project_id: string; open: number; total: number }>(
    `select i.project_id,
            count(*) filter (where s.category <> 'done')::int as open,
            count(*)::int as total
       from squareup.issues i join squareup.statuses s on s.id = i.status_id
      group by i.project_id`);
  const byId = new Map(counts.map((c) => [c.project_id, c]));
  return json({
    projects: projects.map((p) => ({ ...p, open_issues: byId.get(p.id)?.open ?? 0, total_issues: byId.get(p.id)?.total ?? 0 })),
  });
}

export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const input = await body<{ key?: string; name?: string; description?: string; hue?: number }>(req);
  if (!input.key || !input.name) return fail(400, 'invalid_request', '`key` and `name` are required.');
  if (!/^[A-Za-z][A-Za-z0-9]{1,9}$/.test(input.key)) {
    return fail(400, 'invalid_request', '`key` must be 2-10 alphanumeric characters starting with a letter, e.g. `BIDS`.');
  }
  const exists = await q(`select 1 from squareup.projects where upper(key) = upper($1)`, [input.key]);
  if (exists.length) return fail(409, 'project_exists', `Project key ${input.key.toUpperCase()} is taken.`);
  // The person who creates a project owns it (#459). An agent key that creates
  // one is not made an owner: an owner role is granted to people by name.
  const project = await createProject({
    key: input.key, name: input.name, description: input.description, hue: input.hue,
    owner_actor_id: ctx.actor.kind === 'human' ? ctx.actor.id : null,
  }, ctx.actor.id);
  return json({ project }, 201);
}
