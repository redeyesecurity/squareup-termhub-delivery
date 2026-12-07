import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q1 } from '@/lib/db';
import { addIssuesToOrgSprint, removeIssuesFromOrgSprint } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Populate or trim a cross-project (org) sprint (#270): set/clear org_sprint_id
// on issues by key, from any project. Only valid for an org sprint (project_id
// null); per-project sprint membership is issue.sprint_id, edited on the issue.
async function orgSprintOr404(id: string) {
  const sprint = await q1<{ id: string; project_id: string | null }>(
    `select id, project_id from squareup.sprints where id = $1`, [id]);
  if (!sprint) return { error: fail(404, 'sprint_not_found', 'No such sprint.') };
  if (sprint.project_id !== null) {
    return { error: fail(400, 'not_an_org_sprint', 'This id is a per-project sprint; set the issue sprint on the issue instead.') };
  }
  return { sprint };
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const gate = await orgSprintOr404(id);
  if ('error' in gate) return gate.error;
  const { keys } = await body<{ keys?: string[] }>(req);
  if (!Array.isArray(keys) || !keys.length) return fail(400, 'invalid_request', 'Send {"keys": ["SQ-1", ...]}.');
  const added = await addIssuesToOrgSprint(id, keys, ctx.actor.id);
  return json({ added });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const gate = await orgSprintOr404(id);
  if ('error' in gate) return gate.error;
  const { keys } = await body<{ keys?: string[] }>(req);
  if (!Array.isArray(keys) || !keys.length) return fail(400, 'invalid_request', 'Send {"keys": ["SQ-1", ...]}.');
  const removed = await removeIssuesFromOrgSprint(id, keys, ctx.actor.id);
  return json({ removed });
}
