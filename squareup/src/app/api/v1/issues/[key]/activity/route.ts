import { fail, guard, isResponse, json } from '@/lib/api';
import { parseActivityQuery } from '@/lib/activity-query';
import { getIssue, issueActivity } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const issue = await getIssue(key, ctx.scope);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  // `?kind=` and `?limit=` (#368). The kind filter is applied before the window.
  const query = parseActivityQuery(new URL(req.url).searchParams);
  if (!query.ok) return fail(400, 'invalid_request', query.message);
  return json({ activity: await issueActivity(issue.id, query.limit, query.kinds) });
}
