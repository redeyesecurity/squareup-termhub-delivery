// Pure of imports on purpose: scripts/evidence-in-review-check.mjs runs this
// standalone under node --experimental-strip-types, with the database, event
// log and logger injected, so every branch is checked without a database.
//
// One move, two callers: a closed forge issue (SQ-1415, issue-intake-receiver)
// and a [done-evidence] comment (SQ-1723, the comments POST). Both mean "the
// work landed, the sidecar still has to verify it", so both park the ticket in
// In Review, never in Done, and never touch the claim.

/** The status a ticket waits in once its work has landed, until the sidecar closes it. */
export const IN_REVIEW_STATUS = 'In Review';

export interface InReviewDeps {
  q1: (sql: string, params: unknown[]) => Promise<unknown>;
  q: (sql: string, params: unknown[]) => Promise<unknown>;
  logEvent: (e: {
    issue_id: string; project_id: string; actor_id?: string | null; kind: string;
    field: string; from_value: string; to_value: string; payload: Record<string, unknown>;
  }) => Promise<void>;
  warn: (code: string, message: string, ctx: Record<string, unknown>) => void;
}

export type InReviewOutcome = 'moved' | 'done' | 'already' | 'no_status';

/**
 * Move a ticket to In Review. Skipped when it is already done or already there,
 * and skipped with a warning when the project has no such status: a missing
 * status must never undo or fail the write that asked for the move.
 * Moves from any other status, Blocked included (a status write is not a claim).
 */
export async function moveToInReview(
  deps: InReviewDeps,
  ticket: { id: string; key: string },
  current: { name: string; category: string; project_id: string },
  why: string,
  payload: Record<string, unknown>,
  actorId: string | null = null,
): Promise<InReviewOutcome> {
  if (current.category === 'done') return 'done';
  if (current.name.toLowerCase() === IN_REVIEW_STATUS.toLowerCase()) return 'already';
  const target = (await deps.q1(
    `select id from squareup.statuses where project_id = $1 and lower(name) = lower($2)`,
    [current.project_id, IN_REVIEW_STATUS])) as { id: string } | null | undefined;
  if (!target) {
    deps.warn('intake.status_missing',
      `project ${current.project_id} has no status "${IN_REVIEW_STATUS}", leaving ${ticket.key} in place`,
      { project_id: current.project_id, issue: ticket.key });
    return 'no_status';
  }
  await deps.q(`update squareup.issues set status_id = $2, updated_at = now() where id = $1`,
    [ticket.id, target.id]);
  await deps.logEvent({
    issue_id: ticket.id, project_id: current.project_id, actor_id: actorId, kind: 'issue.transitioned',
    field: 'status', from_value: current.name, to_value: IN_REVIEW_STATUS,
    payload: { ...payload, why },
  });
  return 'moved';
}
