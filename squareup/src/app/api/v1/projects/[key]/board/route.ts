import { fail, guard, isResponse, json } from '@/lib/api';
import { getProject, listIssues, listSprints, projectStatuses } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** One call returns a whole board: columns plus the cards already grouped. */
export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const project = await getProject(key, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${key}`);

  const sprintParam = new URL(req.url).searchParams.get('sprint') ?? 'active';
  const [statuses, sprints, issues] = await Promise.all([
    projectStatuses(project.id),
    listSprints(project.id),
    listIssues({ scope: ctx.scope,  project: key, sprint: sprintParam === 'all' ? undefined : sprintParam, limit: 500 }),
  ]);

  const columns = statuses.map((s) => ({
    status: s,
    issues: issues.filter((i) => i.status_id === s.id),
  }));
  return json({ project, sprints, columns, total: issues.length });
}
