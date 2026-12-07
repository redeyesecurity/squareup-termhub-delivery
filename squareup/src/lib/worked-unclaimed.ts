/**
 * "Worked but unclaimed": an open ticket with agent activity on it and nobody
 * holding it (SQ-1429, #74). The mirror image of "up for grabs": work
 * happening OFF the board rather than work nobody picked up.
 *
 * The facts come from SQL (perspective.ts, workedUnclaimed); the decision is
 * here, with no imports, so scripts/worked-unclaimed-check.mjs asserts it case
 * by case and the panel and any later report share one copy of the rule.
 */

export interface WorkedFacts {
  /** The ticket's status category. */
  done: boolean;
  /** Somebody holds the claim right now. */
  claimed: boolean;
  /** Hours since the newest agent-authored or VCS event, null when none. */
  lastActivityHours: number | null;
  /** Who produced that newest event: an actor handle, or null for the webhook. */
  lastActor: string | null;
  /** What the newest event was, e.g. `issue.commented`, `vcs.mentioned`. */
  lastKind: string | null;
}

/** Activity within this many hours counts as "being worked". */
export const WORKED_WINDOW_HOURS = 6;

/**
 * Event kinds that are evidence of work. Comments and code links are what an
 * agent leaves behind; the vcs.* kinds are what its pull request leaves behind
 * through the webhook. Claims, releases and transitions are board motion, not
 * work, and status changes made by the webhook are excluded for the same
 * reason.
 */
export const WORK_EVENT_KINDS = [
  'issue.commented', 'issue.code_linked',
  'vcs.mentioned', 'vcs.pr_state', 'vcs.merged_not_closing', 'vcs.merged_partial',
  'vcs.merged_case_needs_approval',
];

export function workedUnclaimedVerdict(f: WorkedFacts, windowHours = WORKED_WINDOW_HOURS): { flag: boolean; detail: string } {
  if (f.done || f.claimed) return { flag: false, detail: '' };
  if (f.lastActivityHours === null || f.lastActivityHours > windowHours) return { flag: false, detail: '' };
  const who = f.lastActor ? `by ${f.lastActor}` : 'by a pull request';
  const what = f.lastKind?.startsWith('vcs.') ? 'pull request activity' : f.lastKind === 'issue.code_linked' ? 'a code link' : 'a comment';
  const age = f.lastActivityHours < 1 ? 'under an hour ago' : `${Math.round(f.lastActivityHours)}h ago`;
  return { flag: true, detail: `${what} ${who} ${age}, nobody holds it` };
}
