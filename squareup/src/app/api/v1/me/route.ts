import { guard, isResponse, json } from '@/lib/api';
import { q } from '@/lib/db';
import { isQuarantined, QUARANTINE_ROOM } from '@/lib/quarantine';
import { getCardSoft } from '@/lib/agent-cards';
import { AUTHORITY_SUMMARY, UNREADABLE_SUMMARY } from '@/lib/agent-card';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** An agent's first call: who am I, what am I holding, what is mine. */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const [teams, claims, assigned, card] = await Promise.all([
    q(`select t.id, t.key, t.name, tm.role from squareup.teams t
         join squareup.team_members tm on tm.team_id = t.id where tm.actor_id = $1 order by t.name`, [ctx.actor.id]),
    // SQ-348: an EXPIRED claim is not a claim. This query had no expiry
    // predicate, so /me listed leases that had run out as though they were live:
    // measured 2026-08-28, CAVER-66 showed here twenty-two hours after its lease
    // ended. The list filter in model.ts (`claimed=no`) already applies exactly
    // this predicate, so the two surfaces disagreed about the same fact.
    q(`select i.key, i.title, i.claim_at, i.claim_expires_at from squareup.issues i
        where i.claim_actor_id = $1
          and (i.claim_expires_at is null or i.claim_expires_at > now())
        order by i.claim_at desc`, [ctx.actor.id]),
    q(`select i.key, i.title, i.priority, s.name as status_name, s.category as status_category
         from squareup.issues i join squareup.statuses s on s.id = i.status_id
        where i.assignee_id = $1 and s.category <> 'done' order by i.rank`, [ctx.actor.id]),
    // Agents only. A human has no card and `assurance` below says so by being
    // null rather than by being 'probation', which would read as a person who
    // failed a qualification they were never asked to take (SQ-1514).
    //
    // getCardSoft, not getCard: this is the agent's FIRST CALL, and adding the
    // card to it made it depend on a table that may not exist. A preview deploy
    // runs the branch against the un-migrated production database, so /me
    // answered 500 to every agent on this PR's own preview. An informational
    // block must never take this endpoint down.
    ctx.actor.kind === 'agent' ? getCardSoft(ctx.actor.id) : Promise.resolve(null),
  ]);
  // Quarantine is spelled out rather than left to be inferred from a timestamp
  // on the actor, because the point of it is that an agent finds out BEFORE it
  // spends a request being refused (SQ-349).
  const quarantine = isQuarantined(ctx.actor)
    ? { since: ctx.actor.quarantined_at, reason: ctx.actor.quarantine_reason ?? null, room: QUARANTINE_ROOM }
    : null;
  // The card, spelled out for the same reason the quarantine above is: an agent
  // should find out what it is entitled to BEFORE it spends a request finding
  // out, and `no_current_card` arriving mid-incident is the worst moment to
  // learn it. `authority` is derived here and nowhere stored; see db/040.
  //
  // `undefined` means the read FAILED and `null` means there is no card, and
  // they are told apart here because they mean opposite things to the agent
  // reading them. Both yield `probation`, since nothing unverified gets
  // authority, but only one of them is a statement about the agent.
  const assurance = ctx.actor.kind !== 'agent' ? null
    : card === undefined
      ? {
          authority: 'probation' as const, summary: UNREADABLE_SUMMARY,
          card_state: 'unreadable' as const, operator: null,
          scope_actions: [] as string[], expires_at: null, needs_renewal: false,
        }
      : {
          authority: card?.authority ?? 'probation',
          summary: AUTHORITY_SUMMARY[card?.authority ?? 'probation'],
          card_state: card?.state ?? 'none',
          operator: card?.operator_handle ?? null,
          scope_actions: card?.scope_actions ?? [],
          expires_at: card?.expires_at ?? null,
          needs_renewal: card?.needs_renewal ?? false,
        };
  return json({ actor: ctx.actor, via: ctx.via, scopes: ctx.scopes, quarantine, assurance, teams, claims, assigned });
}
