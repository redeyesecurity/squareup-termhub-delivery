import { body, enumMessage, fail, guard, isResponse, json, requireCapability } from '@/lib/api';
import { createIssue, getProject, HttpError, listIssues, statusNamesInScope, type CreateIssueInput } from '@/lib/model';
import {
  ISSUE_FILTER_ENUMS, firstUnknownParam, unknownParamMessage, unknownStatusMessage,
} from '@/lib/issue-filter';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const list = (v: string | null) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const u = new URL(req.url);
  const p = u.searchParams;

  // SQ-803: an unknown query param name used to be ignored, which is why
  // `?state=banana` answered with the full page (the real name is `status`).
  // Refused now so the caller sees the typo instead of a wrong count.
  const stray = firstUnknownParam(p.keys());
  if (stray !== null) return fail(400, 'unknown_param', unknownParamMessage(stray), { param: stray });

  // SQ-803: an unknown enum VALUE on a known filter used to answer empty
  // (`?priority=urgent`, `?status_category=running`, `?claimed=maybe`,
  // `?unblocked=maybe`, `?order=whenever`). Refused now, one bad value at a
  // time so the caller reads the field that is wrong rather than the whole
  // list of what a request is allowed to say.
  for (const { field, allowed, list: isList } of ISSUE_FILTER_ENUMS) {
    if (isList) {
      const values = list(p.get(field));
      const bad = values?.find((v) => !allowed.includes(v));
      if (bad !== undefined) return fail(400, 'invalid_enum', enumMessage(field, bad, allowed));
    } else {
      const value = p.get(field);
      // An empty string means "not sent" here, same as null: it is what the
      // browser produces from a form field left blank, and the caller who
      // wrote `?claimed=` did not choose `yes` or `no`. Anything else that is
      // not in the set is a refusal.
      if (value !== null && value !== '' && !allowed.includes(value)) {
        return fail(400, 'invalid_enum', enumMessage(field, value, allowed));
      }
    }
  }

  // SQ-803: the dynamic enum. `status` names a row in `squareup.statuses`, so
  // the allowed set depends on the workflows the scope can see. Anything the
  // caller sends that names no such row is refused, which turns the second
  // shape reported on the ticket (`status=in_progress`, a category value, and
  // `status=banana`, a typo) from a silent empty page into a stated 400.
  const status = list(p.get('status'));
  if (status?.length) {
    const known = await statusNamesInScope(status, ctx.scope);
    const missing = status.find((n) => !known.has(n.toLowerCase()));
    if (missing !== undefined) {
      return fail(400, 'status_not_found', unknownStatusMessage(missing), { missing });
    }
  }

  const claimed = p.get('claimed');
  const type = list(p.get('type'));
  const statusCategory = list(p.get('status_category'));
  const priority = list(p.get('priority'));
  const issues = await listIssues({
    scope: ctx.scope,
    project: p.get('project') ?? undefined,
    type,
    status,
    statusCategory,
    priority,
    assignee: p.get('assignee') ?? undefined,
    team: p.get('team') ?? undefined,
    sprint: p.get('sprint') ?? undefined,
    orgSprint: p.get('org_sprint') ?? undefined,
    epic: p.get('epic') ?? undefined,
    parent: p.get('parent') ?? undefined,
    claimed: claimed === 'yes' ? 'yes' : claimed === 'no' ? 'no' : undefined,
    unblocked: p.get('unblocked') === 'true',
    backlog: p.get('backlog') === 'true',
    q: p.get('q') ?? undefined,
    order: p.get('order') ?? undefined,
    dir: (p.get('dir') as 'asc' | 'desc' | null) ?? undefined,
    limit: p.get('limit') ? Number(p.get('limit')) : undefined,
    offset: p.get('offset') ? Number(p.get('offset')) : undefined,
  });
  return json({ issues, count: issues.length });
}

export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const input = await body<CreateIssueInput>(req);
  if (!input.project || !input.title) {
    return fail(400, 'invalid_request', '`project` and `title` are required.');
  }
  const project = await getProject(input.project, ctx.scope);
  if (!project) return fail(404, 'project_not_found', `No project ${input.project}`);
  const denied = requireCapability(ctx, 'issue.create', project.id);
  if (denied) return denied;

  try {
    const issue = await createIssue(input, ctx.actor.id);
    await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
      action: 'issue.create', objectType: 'issue', objectId: issue.key, projectKey: project.key,
      detail: { type: issue.type },
    });
    return json({ issue }, 201);
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
