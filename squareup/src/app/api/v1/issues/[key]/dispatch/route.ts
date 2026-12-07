import { body, fail, guard, isResponse, json } from '@/lib/api';
import { can, scopeFor } from '@/lib/access';
import { auditCtx, recordAudit, recordAuditRequired } from '@/lib/audit';
import { actorById } from '@/lib/auth';
import { CHAT_MAX_CHARS, chatGuard } from '@/lib/chat-guard';
import { insertRoomMessage } from '@/lib/chat-post';
import { q1 } from '@/lib/db';
import {
  DISPATCH_DEFAULT_LEASE_MINUTES, dispatchAgentRefusal, dispatchConfig, dispatchRefusal, startDispatch, type DispatchDeps,
} from '@/lib/dispatch';
import { lineageRecord, parseLineage } from '@/lib/lineage';
import { afterResponse, beginRequest, currentRequestId, logger } from '@/lib/logger';
import { addComment, claimIssue, getIssue, HttpError, logEvent } from '@/lib/model';
import { projectRoom } from '@/lib/rooms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Dispatch a ticket to an agent (#443). OFF unless SQUAREUP_DISPATCH_ENABLED
 * and the endpoint are set; off, this answers 404 to everyone, signed in or
 * not, so a deployment that never turned it on has no such route.
 *
 * Body: `{"agent": "<handle>", "lease_minutes"?: n}`. People only, with
 * project.manage on the ticket's project. 202 once the claim is won and the
 * room line is posted; the completion runs after the response, and its outcome
 * lands on the ticket as an `issue.dispatch_responded` or
 * `issue.dispatch_failed` event. src/lib/dispatch.ts has the rest.
 */
export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const config = dispatchConfig();
  if (!config) {
    beginRequest(req);
    return fail(404, 'not_found', 'No such route.');
  }
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;

  // People first, before the ticket is even looked up: an agent learns nothing
  // about the ticket from a refusal.
  if (ctx.actor.kind !== 'human') {
    const r = dispatchRefusal(ctx.actor, false)!;
    return fail(r.status, r.code, r.message);
  }
  const issue = await getIssue(key, ctx.scope);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const refused = dispatchRefusal(ctx.actor, can(ctx.scope, 'project.manage', issue.project_id, issue.epic_id ?? null));
  if (refused) return fail(refused.status, refused.code, refused.message);

  const input = await body<{ agent?: unknown; lease_minutes?: unknown }>(req);
  const handle = typeof input.agent === 'string' ? input.agent.trim().replace(/^@/, '') : '';
  if (!handle) return fail(400, 'invalid_request', '`agent` is required: the handle of a registered agent actor.');
  const notWorker = dispatchAgentRefusal(handle);
  if (notWorker) return fail(notWorker.status, notWorker.code, notWorker.message);
  const lease = input.lease_minutes === undefined ? DISPATCH_DEFAULT_LEASE_MINUTES : Number(input.lease_minutes);
  if (!Number.isInteger(lease) || lease <= 0) return fail(400, 'invalid_request', '`lease_minutes` must be a positive whole number.');

  const agentRow = await q1<{ id: string }>(
    `select id from squareup.actors where lower(handle) = lower($1) and kind = 'agent' and active`, [handle]);
  const agent = agentRow ? await actorById(agentRow.id) : null;
  if (!agent) return fail(404, 'agent_not_found', `No active agent actor @${handle}.`);
  if (agent.quarantined_at) return fail(409, 'agent_quarantined', `@${agent.handle} is quarantined and cannot take work.`);
  // The agent must be able to claim here itself: dispatch acts AS the agent,
  // so it cannot give an agent reach or a role it does not have.
  if (!can(await scopeFor(agent), 'issue.claim', issue.project_id, issue.epic_id ?? null)) {
    return fail(403, 'agent_cannot_claim', `@${agent.handle} has no role on this project that can claim work.`);
  }

  // Built once, from this request: the steps after the response still carry
  // its request id and address in their audit rows.
  const audit = auditCtx(req, ctx.actor, { requestId: currentRequestId() });
  const projectKey = String(issue.project_key ?? '') || null;
  const deps: DispatchDeps = {
    claim: async (k, agentId, minutes) => {
      const r = await claimIssue(k, agentId, minutes, {});
      return r.ok ? { ok: true, via: r.via ?? null } : { ok: false, holder: r.holder ?? null };
    },
    announce: async (roomKey, roomId, agentId, md, issueKey) => {
      const guarded = chatGuard(md, roomKey);
      if (guarded) throw new Error(guarded.code);
      if (md.length > CHAT_MAX_CHARS) throw new Error('chat_too_long');
      const { message } = await insertRoomMessage({ room: roomKey, roomId, actorId: agentId, md, explicitKey: issueKey });
      return { id: message.id };
    },
    addComment: async (issueId, projectId, agentId, md, model) => {
      const parsed = parseLineage({ model, task: 'dispatch', read: [issue.key] }, 'agent');
      const lineage = parsed.ok ? lineageRecord(parsed, md) : {};
      return addComment({ issueId, projectId, actorId: agentId, md, payload: { ...lineage, via: 'dispatch' } });
    },
    logEvent: (e) => logEvent(e),
    // dispatch.request is fail-closed (#466): it is written before the ticket
    // is sent to the endpoint, and recordAuditRequired throws
    // AuditUnavailableError (an HttpError, 503 below) instead of letting the
    // call go out unrecorded. Every other step is fail-open.
    audit: async (action, detail, objectId) => {
      const input = { action, objectType: 'issue', objectId, projectKey, detail };
      if (action === 'dispatch.request') await recordAuditRequired(audit, input);
      else await recordAudit(audit, input);
    },
    schedule: afterResponse,
    warn: (code, message) => logger.warn(code, message, { case: issue.key }),
  };

  try {
    const out = await startDispatch(deps, {
      issue: {
        id: String(issue.id), key: String(issue.key), project_id: String(issue.project_id), project_key: projectKey,
        title: String(issue.title ?? ''), body: (issue.body_markdown as string | null) ?? null,
        type: (issue.type as string | null) ?? null, priority: (issue.priority as string | null) ?? null,
        status: (issue.status_name as string | null) ?? null,
      },
      agent: { id: agent.id, handle: agent.handle, kind: agent.kind },
      by: { id: ctx.actor.id, handle: ctx.actor.handle, kind: ctx.actor.kind },
      room: await projectRoom(String(issue.project_id)),
      leaseMinutes: lease,
      config,
    });
    if (!out.ok) return fail(out.status, out.code, out.message, { holder: out.holder });
    return json({ dispatched: true, state: out.state, agent: agent.handle, via: out.via, room: out.room, message_id: out.message_id }, 202);
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
