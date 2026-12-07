import { body, fail, guard, isResponse, issueContext, json, requireIssueWrite } from '@/lib/api';
import { HttpError, updateIssue } from '@/lib/model';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Convenience alias for PATCH {status}. One call is what an agent wants. */
export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const { status, resolution, expected_version } = await body<{ status?: string; resolution?: string; expected_version?: number }>(req);
  if (!status) return fail(400, 'invalid_request', '`status` is required.');
  const target = await issueContext(key);
  if (!target) return fail(404, 'issue_not_found', `No issue ${key}`);
  // Moving work you hold is contributor-level; moving somebody else's is not.
  const denied = await requireIssueWrite(ctx, target);
  if (denied) return denied;
  try {
    // Same precondition as PATCH, body-carried (SQ-306): a move against a row
    // somebody else moved first is a 409, not a silent overwrite.
    if (expected_version !== undefined && (!Number.isInteger(expected_version) || expected_version < 1)) {
      return fail(400, 'bad_if_match', `expected_version must be the integer version from GET (issue.version). Got ${JSON.stringify(expected_version)}. Nothing was changed.`);
    }
    const issue = await updateIssue(key, { status, resolution }, ctx.actor.id, expected_version);
    await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
      action: 'issue.transition', objectType: 'issue', objectId: issue.key, projectKey: issue.project_key as string | null,
      detail: { to_status: status, resolution: resolution ?? null },
    });
    return json({ issue }, { headers: { ETag: `"${issue.version}"`, 'X-Issue-Version': String(issue.version) } });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
