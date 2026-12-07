/**
 * The agent's qualification card, and the authority derived from it
 * (SQ-1514, part of SQ-1513).
 *
 * WHAT THIS IS. SquareUP already holds three of the four pieces an agentic
 * zero-trust architecture asks for. The ACCESS gate is the key hash, `scopeFor`
 * and project RBAC; the RUNTIME gate is `RULES`, the claim compare-and-set, the
 * sprint and blocker locks, quarantine and the strike detectors; the record is
 * `squareup.events` and the app log shipped to Caver. The harness that makes
 * all of it non-bypassable is `guard()` in api.ts, which every /api/v1 route
 * funnels through.
 *
 * What none of it has is an answer to "is this agent QUALIFIED for this". An
 * agent is registered and immediately holds its creator's reach. Entitlement is
 * therefore a property of whoever registered it and never a property of the
 * agent itself. The card is that missing input: tested, drilled, a tested safe
 * state, and a named human who can stop it.
 *
 * WHY THE DECISIONS LIVE HERE AND NOT IN THE ROUTE. Same split as quarantine.ts,
 * rules.ts, consequential-action.ts and gate-stage.ts: this module takes ZERO
 * imports, so scripts/agent-card-check.mjs loads it and asserts every refusal
 * with no database. Authority decisions that can only be exercised against
 * production are authority decisions nobody exercises.
 *
 * WHAT IS ENFORCED TODAY, STATED PLAINLY. The card gates ONE thing: requesting
 * a consequential action (db/028, SQ-1001). It does not gate claiming, writing,
 * commenting or chat, and `authorityFor` returning `probation` for most of the
 * fleet right now is the correct and expected reading. Saying otherwise would be
 * the exact failure rules.ts exists to prevent, so the rule this file backs is
 * written to the narrow truth and docs/AGENT-ASSURANCE.md says which gates are
 * enforced and which are not. Widening it is SQ-1519, and it is blocked on the
 * fleet actually holding cards, which is real work: backfilling rows to make the
 * switch flippable would put "tested" in the database about agents nobody
 * tested.
 */

/** The consequential action kinds a card can carry. Mirrors CONSEQUENTIAL_ACTIONS. */
export type CardAction = 'isolate_host' | 'block_account' | 'close_case' | 'run_playbook';

/**
 * Repeated rather than imported, because this module takes no imports by
 * design. scripts/agent-card-check.mjs asserts it equals the list in
 * consequential-action.ts and the CHECK constraint in db/040, so the three
 * cannot drift. That is the same arrangement enum-parity-check.mjs already
 * holds between types.ts and the schema.
 */
export const CARD_ACTIONS: readonly CardAction[] = [
  'isolate_host', 'block_account', 'close_case', 'run_playbook',
];

/** How long a freshly issued card is good for. */
export const DEFAULT_CARD_TTL_DAYS = 90;

/**
 * The card as the decisions see it. Dates arrive as strings from the driver and
 * as Dates from a caller that built one, so both are accepted everywhere.
 */
export interface AgentCard {
  actor_id: string;
  tested_at: string | Date;
  tested_ref: string;
  drilled_at: string | Date;
  drilled_what: string;
  safe_state: string;
  safe_state_tested_at: string | Date;
  operator_id: string;
  scope_actions: readonly string[];
  issued_by: string;
  issued_at: string | Date;
  expires_at: string | Date;
  revoked_at?: string | Date | null;
  revoke_reason?: string | null;
}

/**
 * What a card entitles. Ordered, but deliberately NOT compared with `>=`
 * anywhere: `operate` is not "probation plus more", it is probation plus a
 * NAMED set of action kinds, and a rank comparison would quietly turn "may
 * isolate a host" into "may do anything below isolating a host".
 *
 * - `probation`: no current card. Everything SquareUP allowed before the card
 *   existed, and nothing consequential.
 * - `assist`:    a current card carrying no consequential scope. The normal
 *   state of a qualified agent, and not a lesser one.
 * - `operate`:   a current card naming at least one consequential action kind.
 */
export type Authority = 'probation' | 'assist' | 'operate';

/**
 * What to say when the card could not be read at all. Separate from
 * AUTHORITY_SUMMARY because the authority really is `probation` (nothing
 * unverified gets authority) while the REASON is not "you have no card".
 */
export const UNREADABLE_SUMMARY =
  'Your card could not be read, so nothing is taking it as qualification. This is a fault on our side, ' +
  'not a decision about you: do not treat it as a revocation and do not retry it in a loop. Everything ' +
  'not gated on a card still works.';

export const AUTHORITY_SUMMARY: Record<Authority, string> = {
  probation:
    'No current card. Reads, chats and works tickets as before, and cannot request a consequential action.',
  assist:
    'Carded: tested, drilled, a tested safe state and a named operator. Carries no consequential authority.',
  operate:
    'Carded, and entitled to REQUEST the consequential actions named on the card. A human still approves each one.',
};

/** Refusal codes. Listed on the `agent-card-before-authority` rule in rules.ts. */
export const NO_CARD_CODE = 'no_current_card';
export const OUTSIDE_CARD_CODE = 'action_outside_card';

const ms = (v: string | Date | null | undefined): number => {
  if (v === null || v === undefined) return Number.NaN;
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
};

/**
 * Is this card current?
 *
 * Three ways to be not-current and they are different things, which is why
 * `cardState` below reports which. The unreadable clock is the one worth
 * stating: an `expires_at` that does not parse is NaN, and `NaN > now` is
 * false, so it reads as expired. That direction is deliberate and is the only
 * safe one. A card whose expiry cannot be read must never read as qualified.
 */
export function isCurrent(card: AgentCard | null | undefined, now: Date): boolean {
  if (!card) return false;
  if (card.revoked_at) return false;
  return ms(card.expires_at) > now.getTime();
}

/**
 * `unreadable` is not a state a card is in; it is a state the READER is in, and
 * it exists because the alternative is worse in both directions.
 *
 * A card read can fail for reasons that have nothing to do with the agent: a
 * preview deploy runs new code against the un-migrated production database, so
 * `agent_cards` genuinely does not exist there, and a pooler blip is a failure
 * at any time. Reporting that as `none` tells an agent its card was never
 * issued, and reporting it as `current` is the lie that matters. So it is its
 * own value, it never confers authority, and it reads differently from a card
 * somebody revoked.
 */
export type CardState = 'none' | 'revoked' | 'expired' | 'current' | 'unreadable';

/** Why an agent has the authority it has, for a reader rather than a branch. */
export function cardState(card: AgentCard | null | undefined, now: Date): CardState {
  if (!card) return 'none';
  if (card.revoked_at) return 'revoked';
  return ms(card.expires_at) > now.getTime() ? 'current' : 'expired';
}

/** The authority a card confers, derived. Never stored; see db/040. */
export function authorityFor(card: AgentCard | null | undefined, now: Date): Authority {
  if (!isCurrent(card, now)) return 'probation';
  return (card!.scope_actions?.length ?? 0) > 0 ? 'operate' : 'assist';
}

/** Does this card cover this consequential action kind? */
export function cardCovers(card: AgentCard | null | undefined, action: string, now: Date): boolean {
  if (!isCurrent(card, now)) return false;
  return (card!.scope_actions ?? []).includes(action);
}

/**
 * May this actor request this consequential action?
 *
 * Returns null when it may proceed, so a caller reads as
 * `const refused = cardRefusal(...); if (refused) throw ...`, the same shape
 * quarantineRefusal uses.
 *
 * HUMANS ARE NOT CARDED, and are not refused here. The card answers "is this
 * agent qualified"; a human requesting an action is a human, accountable the
 * way people already are, and the approval gate in db/028 still applies to them
 * (nobody decides their own request). Carding people would be a different
 * product with a different argument behind it.
 */
export function cardRefusal(
  actorKind: string,
  card: AgentCard | null | undefined,
  action: string,
  now: Date,
): { code: string; message: string } | null {
  if (actorKind !== 'agent') return null;

  const state = cardState(card, now);
  if (state !== 'current') {
    const because =
      state === 'none' ? 'This agent holds no card.'
      : state === 'revoked'
        ? `This agent's card was revoked.${card?.revoke_reason ? ` Reason given: ${card.revoke_reason}` : ''}`
        : "This agent's card has expired.";
    return {
      code: NO_CARD_CODE,
      message:
        `${because} A consequential action can only be REQUESTED by an agent holding a current card: ` +
        `tested in a test environment, drilled, a tested safe state, and a named human operator who can ` +
        `stop it. Ask your operator to issue or renew one at /people/<handle>. Everything else you could ` +
        `do, you can still do.`,
    };
  }

  if (!cardCovers(card, action, now)) {
    const held = (card!.scope_actions ?? []).slice().sort();
    return {
      code: OUTSIDE_CARD_CODE,
      message:
        `This agent's card does not cover ${action}. It covers ` +
        `${held.length ? held.join(', ') : 'no consequential actions at all'}. ` +
        `An operator widens a card deliberately; it is not widened by asking.`,
    };
  }
  return null;
}

/** Shape of a card being issued, before the clock and the provenance are added. */
export interface CardDraft {
  tested_at?: string | Date | null;
  tested_ref?: string | null;
  drilled_at?: string | Date | null;
  drilled_what?: string | null;
  safe_state?: string | null;
  safe_state_tested_at?: string | Date | null;
  operator_id?: string | null;
  operator_kind?: string | null;
  scope_actions?: readonly string[] | null;
  ttl_days?: number | null;
}

/**
 * Is this draft a card, or a form with the boxes ticked?
 *
 * Returns the problems, in order, empty when it is sound. Every rule here is
 * one of the four lines refusing to be a boolean. The free-text fields have a
 * floor on length for the same reason the sprint override reason does: a field
 * that accepts "x" accepts nothing, and the record it leaves behind is a record
 * of somebody getting past a check.
 */
export function validateDraft(draft: CardDraft, now: Date): string[] {
  const problems: string[] = [];
  const MIN_TEXT = 8;

  const evidenced = (at: unknown, label: string) => {
    const t = ms(at as string | Date);
    if (Number.isNaN(t)) { problems.push(`${label} is required and must be a date.`); return; }
    if (t > now.getTime()) problems.push(`${label} is in the future.`);
  };

  evidenced(draft.tested_at, 'tested_at');
  if (!draft.tested_ref || draft.tested_ref.trim().length < MIN_TEXT) {
    problems.push('tested_ref must point at the test somebody can open: a ticket key, a PR URL or a run id.');
  }

  evidenced(draft.drilled_at, 'drilled_at');
  if (!draft.drilled_what || draft.drilled_what.trim().length < MIN_TEXT) {
    problems.push('drilled_what must say which drill was run, in a line.');
  }

  if (!draft.safe_state || draft.safe_state.trim().length < MIN_TEXT) {
    problems.push('safe_state must say what this agent does when it loses the plot.');
  }
  evidenced(draft.safe_state_tested_at, 'safe_state_tested_at');

  if (!draft.operator_id) {
    problems.push('operator_id is required: a card needs a named human who can stop this agent.');
  } else if (draft.operator_kind && draft.operator_kind !== 'human') {
    // The whole point of the line. An agent nominated as the operator of
    // another agent is a loop with nobody in it, and it reads on the card
    // exactly like a person does.
    problems.push('The operator must be a human. An agent cannot be the operator who stops an agent.');
  }

  for (const a of draft.scope_actions ?? []) {
    if (!(CARD_ACTIONS as readonly string[]).includes(a)) {
      problems.push(`scope_actions contains ${JSON.stringify(a)}, which is not a consequential action kind.`);
    }
  }

  if (draft.ttl_days !== null && draft.ttl_days !== undefined) {
    if (!Number.isFinite(draft.ttl_days) || draft.ttl_days <= 0) {
      problems.push('ttl_days must be a positive number of days.');
    } else if (draft.ttl_days > 365) {
      // A card good for longer than a year is a card nobody will ever look at
      // again, which is the thing expiry exists to prevent.
      problems.push('ttl_days cannot exceed 365: a card that outlives the year it was tested in is not evidence.');
    }
  }
  return problems;
}

/** When a card issued now runs out. */
export function expiryFor(now: Date, ttlDays: number = DEFAULT_CARD_TTL_DAYS): Date {
  return new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);
}

/** Whole days until a card expires; negative once it has. Used by the renewal view. */
export function daysLeft(card: AgentCard, now: Date): number {
  return Math.floor((ms(card.expires_at) - now.getTime()) / (24 * 60 * 60 * 1000));
}

/**
 * Is this card close enough to expiry to chase?
 *
 * A card that expires without warning takes an agent's authority away mid-task
 * and the symptom is a refusal nobody expected, so the renewal window is a
 * property of the card rather than of whoever happens to run a sweep.
 */
export const RENEWAL_WINDOW_DAYS = 14;

export function needsRenewal(card: AgentCard, now: Date): boolean {
  if (card.revoked_at) return false;
  const left = daysLeft(card, now);
  return left <= RENEWAL_WINDOW_DAYS;
}
