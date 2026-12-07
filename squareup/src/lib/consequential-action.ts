/**
 * Consequential SOC actions and the approval state machine (SQ-1001, part of
 * SQ-982).
 *
 * Matt decided (2026-09-15): agents can run SOC operations, but a CONSEQUENTIAL
 * action needs a human to approve it per action. This module is the pure core of
 * that: the closed action list, the pending -> approved/denied/expired state
 * machine, the decide predicate, and the ASCII room lines. It takes ZERO imports
 * (the class quarantine.ts / gate-stage.ts / rules.ts are in), so
 * scripts/consequential-action-check.mjs loads it with no database.
 *
 * Interim authority, on purpose: a decision is allowed by any human who is not
 * the requester. It deliberately does NOT hang off rbac.ts, because SQ-995
 * (agent-scoped RBAC) has not been built; when it is, the role floor layers on
 * top here. The narrow rule now (kind === 'human' and not self) is the same
 * actor-kind gate quarantine.ts and misbehaviour.ts already use for SOC-safety
 * decisions.
 *
 * The primitive shipped UNWIRED. SQ-1518 wires the first executor (close_case)
 * and locks the doors that reach the same outcome without an approval: see
 * closeCaseRefusal below. The other three kinds have no SquareUP door yet (the
 * Caver action client is inert), so there is nothing to bypass for them.
 */

export const CONSEQUENTIAL_ACTIONS = ['isolate_host', 'block_account', 'close_case', 'run_playbook'] as const;
export type ActionKind = (typeof CONSEQUENTIAL_ACTIONS)[number];

export function isConsequential(v: unknown): v is ActionKind {
  return typeof v === 'string' && (CONSEQUENTIAL_ACTIONS as readonly string[]).includes(v);
}

export type ActionStatus = 'pending' | 'approved' | 'denied' | 'expired';

export const DEFAULT_APPROVAL_TTL_MINUTES = 60;

/**
 * The only legal transitions. pending can become any terminal state; a terminal
 * state is terminal. This IS the spec the DB's `update ... where status =
 * 'pending'` compare-and-set implements, asserted so the two cannot drift.
 */
export function transitionAllowed(from: ActionStatus, to: ActionStatus): boolean {
  return from === 'pending' && (to === 'approved' || to === 'denied' || to === 'expired');
}

export function isExpired(createdAt: string | Date, now: Date, ttlMinutes = DEFAULT_APPROVAL_TTL_MINUTES): boolean {
  const started = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  if (Number.isNaN(started)) return false;
  return now.getTime() - started > ttlMinutes * 60_000;
}

export interface Decider {
  id: string;
  kind: string;
}

/**
 * Who may decide: a human, and never the requester. An agent can never approve a
 * consequential action, full stop, which is the whole point of the primitive.
 */
export function mayDecide(requestedBy: string, decider: Decider): boolean {
  return decider.kind === 'human' && decider.id !== requestedBy;
}

// ASCII, bounded well under the room's 1500-char chat_too_long cap.
const clip = (s: string, n: number): string => {
  const v = s.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 3)}...` : v;
};

/**
 * The line posted to the room when an action is requested. A human must be able
 * to act from the line alone, so it spells out both the approve and deny paths
 * with the action id, no lookup required.
 */
export function actionRequestLine(input: {
  issueKey: string; actionKind: ActionKind; requesterHandle: string;
  target: string | null; reason: string | null; actionId: string;
}): string {
  const on = input.target ? ` on ${clip(input.target, 80)}` : '';
  const why = input.reason ? ` (${clip(input.reason, 300)})` : '';
  const id = clip(input.actionId, 80);
  return clip(
    `@human approval needed on ${clip(input.issueKey, 40)}: ${clip(input.requesterHandle, 40)} wants to ` +
    `${input.actionKind}${on}${why}. ` +
    `Approve: POST /api/v1/actions/${id}/approve  Deny: POST /api/v1/actions/${id}/deny`,
    1400);
}

/** The line posted when a request is approved or denied. */
export function actionDecisionLine(input: {
  issueKey: string; actionKind: ActionKind; approved: boolean; deciderHandle: string; note: string | null;
}): string {
  const note = input.note ? `: ${clip(input.note, 300)}` : '';
  return clip(
    `${clip(input.issueKey, 40)}: ${input.actionKind} ${input.approved ? 'APPROVED' : 'DENIED'} by ${clip(input.deciderHandle, 40)}${note}`,
    1400);
}

/** The refusal for closing a case without an approval (SQ-1518). */
export const CLOSE_CASE_CODE = 'close_case_needs_approval';

/**
 * May this move close a case without an approved close_case action?
 *
 * Closing a case by moving its status IS close_case. Before SQ-1518 an agent
 * could do it with a PATCH, a transition or a `/close` comment and no human in
 * it, which made the approval gate a gate with a door beside it. So an agent
 * moving a case INTO a done-category status from outside one is refused,
 * unless:
 *
 *  - the move is the execution of an approved close_case action (a human said
 *    yes to exactly this), or
 *  - it is Caver mirroring a close it has ALREADY made. The source system
 *    reporting what happened is not an agent deciding it, and refusing it
 *    would leave SquareUP disagreeing with the system of record.
 *
 * A human is never refused here: the approval exists to put a human in the
 * loop, and a human closing a case is that human. A non-case, a move between
 * two done statuses, or a move out of done is not a close.
 */
export function closeCaseRefusal(input: {
  actorKind: string;
  isCase: boolean;
  fromCategory: string;
  toCategory: string;
  approvedActionId?: string | null;
  mirror?: boolean;
  issueKey: string;
}): { code: string; message: string } | null {
  if (input.actorKind === 'human') return null;
  if (!input.isCase) return null;
  if (input.toCategory !== 'done' || input.fromCategory === 'done') return null;
  if (input.approvedActionId || input.mirror) return null;
  const key = clip(input.issueKey, 40);
  return {
    code: CLOSE_CASE_CODE,
    message:
      `Closing case ${key} is close_case, a consequential action a human approves. ` +
      `Request it: POST /api/v1/actions {"issue_key":"${key}","action_kind":"close_case","reason":"..."}. ` +
      'It runs when a human approves it.',
  };
}
