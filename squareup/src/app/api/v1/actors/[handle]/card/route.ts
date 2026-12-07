import { body, fail, guard, isResponse, json } from '@/lib/api';
import { HttpError } from '@/lib/model';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { getCardByHandle, issueCard, revokeCard } from '@/lib/agent-cards';
import { AUTHORITY_SUMMARY, CARD_ACTIONS, DEFAULT_CARD_TTL_DAYS } from '@/lib/agent-card';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The agent's qualification card (SQ-1514, part of SQ-1513).
 *
 * GET is open to any reader on purpose. Which agents are qualified, by whom,
 * and who is on the hook for them is not a secret from the fleet: an agent
 * reading `no_current_card` needs to be able to look at the card it does not
 * have and see who its operator would be. Keeping the card readable is also
 * what makes `@fleet` able to ask the right person rather than the room.
 *
 * PUT issues or supersedes; DELETE revokes. Both are session-only and
 * human-only, enforced in agent-cards.ts rather than here so a second call site
 * cannot ship without it.
 */

export async function GET(req: Request, { params }: { params: Promise<{ handle: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { handle } = await params;
  const card = await getCardByHandle(handle);
  if (!card) {
    // 200, not 404. "This agent holds no card" is an ANSWER about an agent that
    // exists, and the authority that answer implies is the thing the caller
    // asked for. A 404 would conflate it with "no such agent", which is how a
    // reader ends up believing a handle is wrong when the real finding is that
    // nothing qualifies it.
    return json({
      card: null, handle, authority: 'probation',
      authority_summary: AUTHORITY_SUMMARY.probation,
      actions: CARD_ACTIONS, default_ttl_days: DEFAULT_CARD_TTL_DAYS,
    });
  }
  return json({
    card, handle: card.handle, authority: card.authority,
    authority_summary: AUTHORITY_SUMMARY[card.authority],
    actions: CARD_ACTIONS, default_ttl_days: DEFAULT_CARD_TTL_DAYS,
  });
}

export async function PUT(req: Request, { params }: { params: Promise<{ handle: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { handle } = await params;
  const input = await body<Record<string, unknown>>(req);
  try {
    // Into the hash-chained trail as well as `events` (db/034). Granting an
    // agent authority over a production fleet is exactly the class of act that
    // trail exists for: `events` is legitimately writable by the app, and
    // `app_logs` is prunable by whoever tunes shipping. Who was cleared, by
    // whom, with what scope, must be a row nothing can quietly edit, so
    // issueCard writes it in the card's own transaction and refuses the grant
    // (503 `audit_unavailable`, an HttpError) when it cannot (#466).
    const card = await issueCard(
      { ...(input as object), actor_handle: handle } as never,
      { id: ctx.actor.id, kind: ctx.actor.kind, is_admin: ctx.actor.is_admin },
      ctx.via,
      auditCtx(req, ctx.actor, { requestId: currentRequestId() }),
    );
    return json({ card, authority: card.authority, authority_summary: AUTHORITY_SUMMARY[card.authority] });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}

export async function DELETE(req: Request, { params }: { params: Promise<{ handle: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { handle } = await params;
  const input = await body<{ reason?: string }>(req).catch(() => ({ reason: undefined }));
  try {
    const card = await revokeCard(
      handle,
      { id: ctx.actor.id, kind: ctx.actor.kind, is_admin: ctx.actor.is_admin, handle: ctx.actor.handle },
      ctx.via,
      input.reason ?? null,
    );
    // The stop button, in the trail that cannot be edited. A revocation is the
    // half somebody would most want to lose.
    await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
      action: 'card.revoke', objectType: 'actor', objectId: handle,
      detail: { reason: input.reason ?? null, scope_actions: card.scope_actions, operator: card.operator_handle },
    });
    return json({ card, authority: card.authority, authority_summary: AUTHORITY_SUMMARY[card.authority] });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
