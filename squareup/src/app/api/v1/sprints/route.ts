import { body, fail, guard, isResponse, json } from '@/lib/api';
import { createOrgSprint, listOrgSprints, orgSprintStats } from '@/lib/model';
import { roleAllows } from '@/lib/rbac';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Cross-project (org) sprints (#270). Per-project sprints live under
// /projects/{key}/sprints; an org sprint has no project, so it lives here.

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const sprints = await listOrgSprints();
  const withStats = await Promise.all(sprints.map(async (s) => ({ ...s, stats: await orgSprintStats(s.id) })));
  return json({ sprints: withStats });
}

// An org sprint spans every project, so there is no single project to check a
// role against. Creating one takes project.manage on at least one project (the
// capability that already governs per-project sprint creation), or admin.
function canManageAnyProject(ctx: { scope: { isAdmin: boolean; roles: Map<string, string> } }): boolean {
  if (ctx.scope.isAdmin) return true;
  for (const role of ctx.scope.roles.values()) {
    if (roleAllows(role as never, 'project.manage')) return true;
  }
  return false;
}

export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!canManageAnyProject(ctx)) {
    return fail(403, 'insufficient_role',
      'Creating an org sprint needs project.manage on at least one project (or admin).',
      { required_for: 'project.manage' });
  }
  const input = await body<{ name?: string; goal?: string; start_date?: string; end_date?: string }>(req);
  const sprint = await createOrgSprint(input, ctx.actor.id);
  return json({ sprint }, 201);
}
