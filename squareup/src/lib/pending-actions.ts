import { q, q1 } from './db';
import { HttpError, logEvent, updateIssue } from './model';
import { projectRoom } from './rooms';
import {
  isConsequential, mayDecide, actionRequestLine, actionDecisionLine,
  type ActionKind, type Decider,
} from './consequential-action';
import { cardRefusal } from './agent-card';
import { getCard } from './agent-cards';

/**
 * The approval primitive, thin IO half (SQ-1001, part of SQ-982).
 *
 * The decisions are pure in consequential-action.ts. This does the database and
 * the room line. Two rules from the rest of the codebase apply. The decision is
 * an atomic compare-and-set (`update ... where status = 'pending'`), the same
 * shape claimIssue uses, so a decided action can never be re-decided in a race.
 * And the request line is posted by ITS OWN poster, not echoHumanReply: echo
 * refuses agent-authored events by design (it exists to stop the board narrating
 * itself), but a consequential request from an AGENT is exactly the case a human
 * must see right now, so this is the deliberate, narrow exception.
 *
 * requestAction records and asks; decideAction records the human's answer and,
 * for close_case, carries it out (SQ-1518): see executeApproved. isolate_host,
 * block_account and run_playbook are still recorded only, because their
 * executor is Caver's action endpoint and that does not exist yet.
 *
 * requestAction is also the one place the agent card is enforced (SQ-1514). It
 * is the narrow enforcement point on purpose: this path is new and carries no
 * live traffic, so the card bites immediately without taking authority off a
 * fleet that has not been carded yet. Widening the card to ordinary writes is
 * SQ-1519 and is blocked on the fleet actually holding cards, which is work
 * somebody does rather than a backfill.
 */

export interface PendingActionRow {
  id: string;
  issue_id: string;
  requested_by: string;
  action_kind: ActionKind;
  params: Record<string, unknown>;
  reason: string | null;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  expires_at: string;
  created_at: string;
}

interface Requester { id: string; handle: string; kind: string }

/** Open a consequential-action request against a case, and ask a human in its room. */
export async function requestAction(input: {
  issueKey: string;
  actionKind: string;
  requester: Requester;
  params?: Record<string, unknown>;
  reason?: string | null;
  target?: string | null;
}): Promise<PendingActionRow> {
  if (!isConsequential(input.actionKind)) {
    throw new HttpError(400, 'invalid_request',
      `action_kind must be one of isolate_host, block_account, close_case, run_playbook. Got ${JSON.stringify(input.actionKind)}.`);
  }

  // THE CARD GATE (SQ-1514, part of SQ-1513). An agent may only REQUEST a
  // consequential action it holds a current card for. A human is not carded and
  // passes through; cardRefusal() owns that rule, not this call site.
  //
  // Here rather than in the route, for the reason api.ts gives about the rule
  // pointer and the strike detector: a check wired into call sites one at a
  // time is a check the next call site quietly ships without, and an executor
  // (SQ-1518) is a second caller that is already planned.
  //
  // It sits BEFORE the issue lookup on purpose. An agent with no card learns
  // that from the refusal rather than from a 404 about a case it was never
  // entitled to act on, and an unqualified agent does not get to probe which
  // case keys exist by watching which error comes back.
  const refused = cardRefusal(
    input.requester.kind,
    await getCard(input.requester.id),
    input.actionKind,
    new Date(),
  );
  if (refused) throw new HttpError(403, refused.code, refused.message);

  const issue = await q1<{ id: string; key: string; project_id: string }>(
    `select id, key, project_id from squareup.issues where upper(key) = upper($1)`, [input.issueKey]);
  if (!issue) throw new HttpError(404, 'issue_not_found', `No issue ${input.issueKey}`);

  const row = (await q1<PendingActionRow>(
    `insert into squareup.pending_actions (issue_id, requested_by, action_kind, params, reason)
     values ($1, $2, $3, $4::jsonb, $5) returning *`,
    [issue.id, input.requester.id, input.actionKind, JSON.stringify(input.params ?? {}), input.reason ?? null]))!;

  await logEvent({
    issue_id: issue.id, project_id: issue.project_id, actor_id: input.requester.id, kind: 'action.requested',
    payload: { action_id: row.id, action_kind: input.actionKind, target: input.target ?? null },
  });

  // The narrow exception to echo's agent-never-echoes rule: post the ask so a
  // human sees it now, authored by the requester (which may be an agent).
  const room = await projectRoom(issue.project_id);
  if (room) {
    const line = actionRequestLine({
      issueKey: issue.key, actionKind: input.actionKind as ActionKind, requesterHandle: input.requester.handle,
      target: input.target ?? null, reason: input.reason ?? null, actionId: row.id,
    });
    await q(
      `insert into squareup.chat_messages (room_id, author_id, body_markdown, issue_id, mentions)
       values ($1, $2, $3, $4, $5)`,
      [room.id, input.requester.id, line, issue.id, ['human']]);
  }
  return row;
}

/** A human approves or denies a pending action. Atomic; never self-approval; agents cannot decide. */
export async function decideAction(
  actionId: string,
  decider: Decider & { handle: string },
  approve: boolean,
  note: string | null,
): Promise<PendingActionRow> {
  const existing = await q1<PendingActionRow & { issue_key: string; project_id: string }>(
    `select pa.*, i.key as issue_key, i.project_id
       from squareup.pending_actions pa join squareup.issues i on i.id = pa.issue_id
      where pa.id = $1`, [actionId]);
  if (!existing) throw new HttpError(404, 'action_not_found', `No pending action ${actionId}`);
  if (existing.status !== 'pending') {
    throw new HttpError(409, 'action_already_decided', `This action is already ${existing.status}.`);
  }
  // Authority is pure and asserted; the two refusals are the rule's enforced codes.
  if (decider.kind !== 'human') {
    throw new HttpError(403, 'not_authorized_to_decide', 'Only a human can decide a consequential action.');
  }
  if (!mayDecide(existing.requested_by, decider)) {
    throw new HttpError(403, 'cannot_self_approve', 'The requester cannot decide their own action.');
  }

  const status = approve ? 'approved' : 'denied';
  // Compare-and-set: only a still-pending, not-yet-expired row moves. A row that
  // expired or was decided since the read above updates nothing.
  const row = await q1<PendingActionRow>(
    `update squareup.pending_actions
        set status = $2, decided_by = $3, decided_at = now(), decision_note = $4
      where id = $1 and status = 'pending' and expires_at > now()
      returning *`,
    [actionId, status, decider.id, note]);
  if (!row) throw new HttpError(409, 'action_already_decided', 'This action was decided or expired first.');

  await logEvent({
    issue_id: existing.issue_id, project_id: existing.project_id, actor_id: decider.id,
    kind: approve ? 'action.approved' : 'action.denied',
    payload: { action_id: actionId, action_kind: existing.action_kind },
  });

  const room = await projectRoom(existing.project_id);
  if (room) {
    const line = actionDecisionLine({
      issueKey: existing.issue_key, actionKind: existing.action_kind, approved: approve,
      deciderHandle: decider.handle, note,
    });
    await q(
      `insert into squareup.chat_messages (room_id, author_id, body_markdown, issue_id, mentions)
       values ($1, $2, $3, $4, $5)`,
      [room.id, decider.id, line, existing.issue_id, []]);
  }
  if (approve) await executeApproved(row, existing.issue_key, existing.project_id);
  return row;
}

/**
 * Carry out an approved action (SQ-1518). close_case only, for now.
 *
 * The move goes through updateIssue like any other close, so the GitHub and
 * Caver post-commit syncs fire exactly as they do for a human's close. It
 * carries the approved action id, which is the only thing that lets a
 * non-human close a case past closeCaseRefusal, and it acts as the REQUESTER:
 * the agent asked, a human said yes, and the timeline reads that way.
 *
 * A failed execution does not undo the approval. The human's answer stands on
 * the record, the failure is recorded beside it, and a person can finish the
 * close by hand; rolling back the approval would make the record say nobody
 * approved something somebody did.
 */
async function executeApproved(row: PendingActionRow, issueKey: string, projectId: string): Promise<void> {
  if (row.action_kind !== 'close_case') return;
  const done = await q1<{ name: string }>(
    `select name from squareup.statuses where project_id = $1 and category = 'done'
       order by case lower(name) when 'done' then 0 when 'closed' then 1 else 2 end, position
      limit 1`, [projectId]);
  const resolution = typeof row.params?.resolution === 'string' ? row.params.resolution : undefined;
  try {
    if (!done) throw new Error('the project has no done-category status');
    await updateIssue(issueKey,
      { status: done.name, ...(resolution !== undefined ? { resolution } : {}) },
      row.requested_by, undefined, { approvedActionId: row.id });
    await logEvent({
      issue_id: row.issue_id, project_id: projectId, actor_id: row.decided_by, kind: 'action.executed',
      payload: { action_id: row.id, action_kind: row.action_kind, to: done.name },
    });
  } catch (err) {
    await logEvent({
      issue_id: row.issue_id, project_id: projectId, actor_id: row.decided_by, kind: 'action.execute_failed',
      payload: { action_id: row.id, action_kind: row.action_kind, error: (err as Error).message },
    }).catch(() => {});
  }
}

export async function getPendingAction(actionId: string): Promise<PendingActionRow | null> {
  return q1<PendingActionRow>(`select * from squareup.pending_actions where id = $1`, [actionId]);
}

/** A pending action enriched for display: with the case key and the handles. */
export interface ActionView extends PendingActionRow {
  issue_key: string;
  requester_handle: string;
  decider_handle: string | null;
}

/** Every action on one case, newest first, for the case page. */
export async function listActionsForIssue(issueKey: string): Promise<ActionView[]> {
  return q<ActionView>(
    `select pa.*, i.key as issue_key, rq.handle as requester_handle, dc.handle as decider_handle
       from squareup.pending_actions pa
       join squareup.issues i on i.id = pa.issue_id
       join squareup.actors rq on rq.id = pa.requested_by
       left join squareup.actors dc on dc.id = pa.decided_by
      where upper(i.key) = upper($1)
      order by pa.created_at desc`, [issueKey]);
}

/** Every still-pending action across all cases, oldest first, for the on-call view. */
export async function listPendingActions(): Promise<ActionView[]> {
  return q<ActionView>(
    `select pa.*, i.key as issue_key, rq.handle as requester_handle, dc.handle as decider_handle
       from squareup.pending_actions pa
       join squareup.issues i on i.id = pa.issue_id
       join squareup.actors rq on rq.id = pa.requested_by
       left join squareup.actors dc on dc.id = pa.decided_by
      where pa.status = 'pending' and pa.expires_at > now()
      order by pa.created_at asc`);
}
