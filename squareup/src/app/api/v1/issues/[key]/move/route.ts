import { body, fail, guard, isResponse, json } from '@/lib/api';
import { auditCtx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { HttpError } from '@/lib/model';
import { moveIssue } from '@/lib/issue-move';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Move an issue between projects, keeping every row and redirecting the old
 * key (#285, SQ-885, SQ-1298).
 *
 * Re-keys from the target project's `next_number`, keeps the same issue id
 * and every dependent row (comments, events, links, attachments, claim,
 * watchers), maps the status by category into the target workflow, clears
 * the project-scoped fields (epic, parent, sprint) that belonged to the OLD
 * project, and leaves a permanent alias so `GET /issues/{old_key}` and
 * `/t/{old_key}` keep answering. `src/lib/issue-move-plan.ts` decides
 * everything about the move (permission, status mapping, the new key, what
 * gets recorded); this route only resolves the caller and hands the decision
 * to `src/lib/issue-move.ts` to apply.
 *
 * Permission is admin, or owner on the source OR the target project
 * (`insufficient_role`, 403): moving work into a project needs the same say
 * over it a project's own settings would. 409 `claim_held` when somebody else
 * holds the ticket; a claimant may move their own.
 */
export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;

  const { project, team } = await body<{ project?: string; team?: string | null }>(req);
  if (!project || typeof project !== 'string') {
    return fail(400, 'invalid_request', 'Body must be `{"project": "CAVER"}`, with an optional `team`.');
  }
  if (team !== undefined && team !== null && typeof team !== 'string') {
    return fail(400, 'invalid_request', '`team` must be a string, or null/omitted to leave it unchanged.');
  }

  try {
    const issue = await moveIssue(
      auditCtx(req, ctx.actor, { requestId: currentRequestId() }),
      key, ctx.actor.id, { project, team }, ctx.scope
    );
    return json({ issue });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
