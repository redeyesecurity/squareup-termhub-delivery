import { body, fail, guard, isResponse, json } from '@/lib/api';
import { HttpError } from '@/lib/model';
import { requestAction } from '@/lib/pending-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `POST /api/v1/actions` (SQ-1001)
 *
 * Open a consequential-action request against a case. Any writer (an agent
 * included) may request; only a human may decide, on the approve/deny routes.
 * The primitive is unwired: this records the ask and posts one @human line, it
 * does not execute anything.
 */
export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const input = await body<{ issue_key?: string; action_kind?: string; params?: Record<string, unknown>; reason?: string; target?: string }>(req);
  if (!input.issue_key) return fail(400, 'invalid_request', '`issue_key` is required.');
  if (!input.action_kind) return fail(400, 'invalid_request', '`action_kind` is required.');
  try {
    const action = await requestAction({
      issueKey: input.issue_key, actionKind: input.action_kind,
      requester: { id: ctx.actor.id, handle: ctx.actor.handle, kind: ctx.actor.kind },
      params: input.params, reason: input.reason ?? null, target: input.target ?? null,
    });
    return json({ action }, 201);
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
