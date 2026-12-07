import { q, q1 } from './db';
import { HttpError, logEvent } from './model';
import { auditedTx, type AuditCtx } from './audit';
import {
  authorityFor, cardState, expiryFor, needsRenewal, validateDraft,
  type AgentCard, type Authority, type CardDraft, type CardState,
} from './agent-card';

/**
 * The card, thin IO half (SQ-1514, part of SQ-1513).
 *
 * Every decision is pure and lives in agent-card.ts, where a check script can
 * load it with no database. This does the rows, the audit events and the
 * joins, and nothing more: the same split pending-actions.ts holds with
 * consequential-action.ts.
 *
 * Issue, revoke and renew are all recorded in `squareup.events`, which is the
 * audit trail. db/025 spells out why that matters and `app_logs` is not enough:
 * the log is best effort, written after the response, and its own migration
 * says rows are safe to delete once shipped. Who was given authority over a
 * production fleet, by whom, and when it was taken away, is not a thing that
 * may quietly age out of a retention window somebody else tunes.
 */

export interface CardRow extends AgentCard {
  revoked_at: string | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

/** A card with the handles filled in, for a page or an API response. */
export interface CardView extends CardRow {
  handle: string;
  operator_handle: string | null;
  /** False when the named operator has been deactivated: see db/040. */
  operator_active: boolean;
  issuer_handle: string | null;
  state: CardState;
  authority: Authority;
  needs_renewal: boolean;
}

const SELECT_VIEW = `
  select c.*, a.handle,
         op.handle as operator_handle, coalesce(op.active, false) as operator_active,
         iss.handle as issuer_handle
    from squareup.agent_cards c
    join squareup.actors a on a.id = c.actor_id
    left join squareup.actors op on op.id = c.operator_id
    left join squareup.actors iss on iss.id = c.issued_by`;

function view(row: (CardRow & {
  handle: string; operator_handle: string | null; operator_active: boolean; issuer_handle: string | null;
}) | null, now: Date): CardView | null {
  if (!row) return null;
  return {
    ...row,
    state: cardState(row, now),
    authority: authorityFor(row, now),
    needs_renewal: needsRenewal(row, now),
  };
}

/**
 * The card an actor holds, or null.
 *
 * Returns the row for ANY actor kind, including a human, and does not decide
 * anything about it. Whether a kind is carded at all is a decision, and
 * decisions live in agent-card.ts; cardRefusal() is the one that knows humans
 * are not carded. A reader here that silently returned null for a human would
 * make "no card" and "not applicable" the same answer.
 */
export async function getCard(actorId: string, now: Date = new Date()): Promise<CardView | null> {
  const row = await q1<never>(`${SELECT_VIEW} where c.actor_id = $1`, [actorId]);
  return view(row as never, now);
}

/**
 * The card, for a surface that must not break when the read fails.
 *
 * WHY THIS EXISTS, AND WHY IT IS NOT WHAT getCard DOES. Adding the card to
 * `GET /api/v1/me` made an agent's FIRST CALL depend on a table that may not be
 * there: a preview deploy runs the branch's code against the un-migrated
 * production database, so `squareup.agent_cards` did not exist and `/me`
 * answered 500 to every agent on PR #337's preview. Measured, not imagined.
 * `deploy.yml` migrates before it builds, so production was never going to see
 * it, which is exactly what makes it the kind of coupling that ships: the one
 * environment where it breaks is the one nobody deploys to.
 *
 * So the rule is per-surface rather than global, and getCard deliberately still
 * throws. An INFORMATIONAL read (`/me`, the person page) must never take its
 * surface down over a card. The ENFORCEMENT read in requestAction must do the
 * opposite and let the error escape, because a gate that cannot read the card
 * it is gating on has to fail closed; swallowing it there would turn a database
 * blip into an open door.
 *
 * Returns `undefined` for "could not read", which is distinct from `null` for
 * "there is no card": the caller has to tell an agent which, and they mean
 * opposite things to whoever is reading it.
 */
export async function getCardSoft(actorId: string, now: Date = new Date()): Promise<CardView | null | undefined> {
  try {
    return await getCard(actorId, now);
  } catch {
    return undefined;
  }
}

export async function getCardByHandle(handle: string, now: Date = new Date()): Promise<CardView | null> {
  const row = await q1<never>(`${SELECT_VIEW} where lower(a.handle) = lower($1)`, [handle]);
  return view(row as never, now);
}

interface Issuer { id: string; kind: string; is_admin?: boolean }

/**
 * Who may issue or change a card.
 *
 * A session act, never a key act, and the reasoning is the one
 * docs/AGENT-ONBOARDING.md already gives about minting: a credential that can
 * widen its own holder's authority means revoking a leaked one ends nothing.
 * The card is authority, so the same rule applies to it, and an agent carding
 * an agent would close exactly that loop. The named operator, the issuer and
 * an admin are the three; anyone else is refused.
 *
 * `via` comes off the auth context rather than being inferred from the actor
 * kind, because a human holding a key is still a key.
 */
function assertMayCard(issuer: Issuer, via: string, existing: CardRow | null) {
  if (via !== 'session') {
    throw new HttpError(403, 'card_needs_a_session',
      'A card is issued from a signed-in session, never from an API key. A key that can widen its own ' +
      'holder\'s authority makes revoking a leaked one meaningless.');
  }
  if (issuer.kind !== 'human') {
    throw new HttpError(403, 'card_needs_a_human',
      'Only a person issues a card. An agent carding an agent is the loop this exists to break.');
  }
  if (!existing) return;
  if (issuer.is_admin) return;
  if (existing.operator_id === issuer.id || existing.issued_by === issuer.id) return;
  throw new HttpError(403, 'not_this_agents_operator',
    'This agent already has a card. Its named operator, its issuer or an admin can change it.');
}

export interface IssueCardInput extends CardDraft {
  actor_handle: string;
}

/**
 * Issue or supersede the card for one agent.
 *
 * An upsert rather than an insert, because db/040 keys the table on the actor:
 * a card is the agent's current qualification, not a log of qualifications, and
 * the history is in `squareup.events`. Superseding clears any revocation, which
 * is the only way back from a revoked card and is deliberately a fresh set of
 * evidence rather than an un-revoke button.
 */
export async function issueCard(
  input: IssueCardInput,
  issuer: Issuer,
  via: string,
  audit: AuditCtx,
  now: Date = new Date(),
): Promise<CardView> {
  const actor = await q1<{ id: string; kind: string; handle: string }>(
    `select id, kind, handle from squareup.actors where lower(handle) = lower($1)`, [input.actor_handle]);
  if (!actor) throw new HttpError(404, 'actor_not_found', `No actor ${input.actor_handle}`);
  if (actor.kind !== 'agent') {
    throw new HttpError(400, 'cards_are_for_agents',
      'Cards qualify agents. A person is accountable the way people already are.');
  }

  const existing = await q1<CardRow>(`select * from squareup.agent_cards where actor_id = $1`, [actor.id]);
  assertMayCard(issuer, via, existing);

  // The operator's KIND is read here and validated there, so the pure half can
  // state the rule without reaching for a table.
  const operator = input.operator_id
    ? await q1<{ id: string; kind: string; active: boolean; handle: string }>(
        `select id, kind, active, handle from squareup.actors where id = $1`, [input.operator_id])
    : null;
  if (input.operator_id && !operator) {
    throw new HttpError(404, 'operator_not_found', `No actor ${input.operator_id} to name as operator.`);
  }
  if (operator && !operator.active) {
    throw new HttpError(400, 'operator_not_active',
      'The named operator must be an active account. A card whose operator cannot sign in names nobody.');
  }

  const problems = validateDraft({ ...input, operator_kind: operator?.kind ?? null }, now);
  if (problems.length) {
    throw new HttpError(400, 'card_not_evidenced', problems.join(' '));
  }

  const expires = expiryFor(now, input.ttl_days ?? undefined);
  const scope = [...new Set(input.scope_actions ?? [])].sort();

  // Fail-closed (#466): the card and its `card.issue` row commit together or
  // not at all. Granting an agent authority over a production fleet is the
  // class of act the hash-chained trail exists for (`events` is writable by
  // the app, `app_logs` is prunable), so when that row cannot be written the
  // grant is refused (503 `audit_unavailable`), never made unrecorded.
  const row = await auditedTx(audit, async (c) => {
    const r = (await c.q1(
    `insert into squareup.agent_cards
       (actor_id, tested_at, tested_ref, drilled_at, drilled_what, safe_state, safe_state_tested_at,
        operator_id, scope_actions, issued_by, issued_at, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9::text[],$10,$11,$12)
     on conflict (actor_id) do update set
       tested_at = excluded.tested_at, tested_ref = excluded.tested_ref,
       drilled_at = excluded.drilled_at, drilled_what = excluded.drilled_what,
       safe_state = excluded.safe_state, safe_state_tested_at = excluded.safe_state_tested_at,
       operator_id = excluded.operator_id, scope_actions = excluded.scope_actions,
       issued_by = excluded.issued_by, issued_at = excluded.issued_at, expires_at = excluded.expires_at,
       revoked_at = null, revoked_by = null, revoke_reason = null
     returning *`,
    [actor.id, input.tested_at, input.tested_ref, input.drilled_at, input.drilled_what,
     input.safe_state, input.safe_state_tested_at, input.operator_id, scope,
     issuer.id, now.toISOString(), expires.toISOString()])) as CardRow;
    return {
      value: r,
      audit: {
        action: 'card.issue', objectType: 'actor', objectId: actor.handle,
        // The same fields the route wrote before this moved here, from the
        // row itself: the view (getCard) reads outside this transaction and
        // cannot see the row until it commits.
        detail: {
          operator: operator?.handle ?? null, scope_actions: r.scope_actions,
          expires_at: r.expires_at, authority: authorityFor(r, now),
          tested_ref: r.tested_ref, drilled_what: r.drilled_what,
        },
      },
    };
  });

  await logEvent({
    actor_id: issuer.id,
    kind: existing ? 'card.renewed' : 'card.issued',
    payload: {
      agent: actor.handle, operator_id: input.operator_id, scope_actions: scope,
      expires_at: expires.toISOString(), authority: authorityFor(row, now),
      superseded: existing ? { expires_at: existing.expires_at, revoked_at: existing.revoked_at } : null,
    },
  });

  return (await getCard(actor.id, now))!;
}

/**
 * Revoke a card. The named operator, the issuer or an admin, effective at once.
 *
 * This is "a named operator who can stop it" made real, and it is deliberately
 * not deactivation or key revocation. db/023 spells out why: both of those end
 * the conversation at exactly the moment somebody wants to have one. Revoking a
 * card drops the agent to `probation` and leaves it logged in, reading
 * everything it could read before, and able to answer for itself.
 *
 * Idempotent-ish by compare-and-set: a second revoke of an already-revoked card
 * changes nothing and refuses, rather than quietly rewriting who revoked it.
 */
export async function revokeCard(
  handle: string,
  revoker: Issuer & { handle: string },
  via: string,
  reason: string | null,
  now: Date = new Date(),
): Promise<CardView> {
  const card = await q1<CardRow & { agent_handle: string }>(
    `select c.*, a.handle as agent_handle
       from squareup.agent_cards c join squareup.actors a on a.id = c.actor_id
      where lower(a.handle) = lower($1)`, [handle]);
  if (!card) throw new HttpError(404, 'card_not_found', `${handle} holds no card.`);
  assertMayCard(revoker, via, card);
  if (card.revoked_at) {
    throw new HttpError(409, 'card_already_revoked', 'This card was already revoked.');
  }

  const row = await q1<CardRow>(
    `update squareup.agent_cards
        set revoked_at = now(), revoked_by = $2, revoke_reason = $3
      where actor_id = $1 and revoked_at is null
      returning *`,
    [card.actor_id, revoker.id, reason]);
  if (!row) throw new HttpError(409, 'card_already_revoked', 'This card was revoked first.');

  await logEvent({
    actor_id: revoker.id,
    kind: 'card.revoked',
    payload: { agent: card.agent_handle, reason, scope_actions: card.scope_actions },
  });

  return (await getCard(card.actor_id, now))!;
}

/** Every card, newest expiry last, for the assurance view. */
export async function listCards(now: Date = new Date()): Promise<CardView[]> {
  const rows = await q<never>(`${SELECT_VIEW} order by c.expires_at asc`);
  return (rows as never[]).map((r) => view(r as never, now)!);
}

/**
 * Agents with no card at all, so the gap is a list rather than a silence.
 *
 * The whole fleet is on this list today and that is the honest reading, not a
 * bug. An assurance page that showed only the carded agents would report a
 * perfectly qualified fleet of three.
 */
export async function listUncardedAgents(): Promise<{ id: string; handle: string; title: string | null }[]> {
  return q<{ id: string; handle: string; title: string | null }>(
    `select a.id, a.handle, a.title
       from squareup.actors a
       left join squareup.agent_cards c on c.actor_id = a.id
      where a.kind = 'agent' and a.active and c.actor_id is null
      order by a.handle`);
}
