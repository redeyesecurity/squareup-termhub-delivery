import { body, fail, guard, isResponse, issueContext, json, requireCapability } from '@/lib/api';
import { claimIssue, getIssue, HttpError } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The call that ends duplicate work. Server-side compare-and-set: exactly one
 * caller wins, everyone else gets a 409 naming the holder.
 *
 * An optional `lease_minutes` does NOT free the claim when it lapses, and this
 * comment used to say it did. Nothing clears `claim_actor_id` on expiry, so the
 * ticket goes on showing a holder that may be long gone. What expiry does is
 * stop the claim defending the ticket: the compare-and-set below also wins when
 * `claim_expires_at <= now()`, and `?claimed=no` lists an expired claim as
 * available again. Takeable, not released (#94).
 *
 * The same is true of a holder who has simply gone quiet (SQ-694): the
 * compare-and-set also wins once the holder's `last_seen_at` is older than
 * `OFFLINE_AFTER_MINUTES`, the same threshold the hourly reaper uses, so a
 * worker that exited without releasing does not go on winning every claim
 * attempt until the next cron pass.
 *
 * Sprint scope is reported here, not enforced (#103, then SQ-1433). A ticket
 * outside the active sprint is claimable; the response says `via: off_sprint`
 * with a note, and the claim is recorded as off-sprint work. Send
 * `{"override_sprint": true, "reason": "..."}` to record why: it is
 * allowed and recorded, since an escape hatch nobody can see is the same
 * failure as no lock. Security tickets skip the check entirely.
 *
 * Dependencies are enforced here too (#118). A ticket with an unresolved
 * `blocks` link pointing at it is refused with `blocked_by_open_issue`, naming
 * every open blocker, because starting B before A lands means building on work
 * that can still change. `{"override_blocked": true, "reason": "..."}` claims
 * it anyway and records an `issue.claimed_blocked` event. Security tickets skip
 * this check as well.
 */
export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const target = await issueContext(key);
  if (!target) return fail(404, 'issue_not_found', `No issue ${key}`);
  const denied = requireCapability(ctx, 'issue.claim', target.project_id, target.epic_id);
  if (denied) return denied;

  const { lease_minutes, override_sprint, override_blocked, reason } = await body<{
    lease_minutes?: number; override_sprint?: boolean; override_blocked?: boolean; reason?: string;
  }>(req);
  try {
    // One `reason` serves both overrides. Asking for two separate fields when a
    // caller has already said why would be ceremony, and the event that records
    // it says which rule was spent.
    const result = await claimIssue(key, ctx.actor.id, lease_minutes, {
      override: override_sprint, overrideReason: reason,
      overrideBlocked: override_blocked, blockedReason: reason,
    });
    if (!result.ok) {
      return fail(409, 'already_claimed', `${key} is already claimed by ${result.holder?.handle ?? 'another actor'}.`, {
        holder: result.holder,
      });
    }
    // `via` says what kind of claim this was: in_sprint, security, override or
    // off_sprint (SQ-1433: off-sprint is reported, never refused).
    // Returned so a caller can tell a normal claim from one that spent the
    // escape hatch, without reading the event log back. `displaced` names the
    // holder this claim took the ticket from and the rule that allowed it
    // (#312), so an agent knows it may be working alongside one that is alive
    // but quiet, and can @-ask before building.
    return json({ claimed: true, via: result.via, displaced: result.displaced ?? null, issue: await getIssue(key, ctx.scope) });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}
