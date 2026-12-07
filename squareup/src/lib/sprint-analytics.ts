/**
 * The numbers behind the sprint pulse panels (#180).
 *
 * Pure, and in its own file with no imports, for the same reason
 * sprint-selection.ts is: the half worth testing must be loadable by a plain
 * node check script that cannot reach the database.
 *
 * WHY THIS READS EVENTS AND NOT ASSIGNMENT. The obvious source for "who did the
 * most" is the assignee, and it is empty: 0 of 49 issues in the active sprint
 * carry one, and `claim_handle` carries 3, because a claim is a lease that gets
 * released rather than a record of who worked. A leaderboard built on either
 * renders blank while looking correct. The events table is where the work
 * actually shows up, so that is what these read.
 */

export type ActorKind = 'human' | 'agent';

/** One row of the activity trail. `squareup.events` joined to its actor. */
export interface ActivityRow {
  issue_key: string;
  kind: string;              // issue.transitioned, issue.commented, ...
  actor_handle: string | null;
  actor_kind: ActorKind | null;
  created_at: string;
}

/** The sprint's issues, as the page already has them. */
export interface SprintIssue {
  key: string;
  // Widened to accept undefined as well as null because IssueRow, which the page
  // already has, leaves absent columns undefined. Narrowing here would force a
  // cast at every call site, and a cast is where a real type error hides.
  type?: string | null;
  status_name?: string | null;
  status_category?: string | null;
  story_points?: number | string | null;
}

const pts = (i: SprintIssue): number => {
  const n = Number(i.story_points ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const isDone = (i: SprintIssue): boolean =>
  (i.status_category ?? '').toLowerCase() === 'done';

/**
 * Events that represent somebody DOING something to a ticket.
 *
 * An allowlist, and the direction matters for the same reason it did in the
 * fleet's drift checker: a denylist means every event kind added later silently
 * starts inflating somebody's contribution count, and nobody sees it. A new kind
 * is ignored here until it is added, which shows up as a number that did not
 * move rather than one that quietly grew.
 *
 * `issue.sprint_changed` is excluded deliberately. Bulk sprint reassignment is a
 * PM tidying the board, and counting it would put whoever ran the sweep at the
 * top of every leaderboard.
 */
export const WORK_EVENTS = new Set([
  'issue.transitioned',
  'issue.commented', 'issue.comment',
  'issue.claimed', 'issue.claim', 'issue.released',
  'issue.code_linked', 'issue.code_unlinked',
  'issue.created',
  'vcs.mentioned', 'vcs.pr_state', 'vcs.closed',
]);

export interface Contributor {
  handle: string;
  kind: ActorKind;
  events: number;
  transitions: number;   // moved a ticket between columns
  comments: number;
  issues: number;        // distinct tickets touched
}

/** Who moved this sprint, most active first. */
export function contributors(rows: ActivityRow[]): Contributor[] {
  const by = new Map<string, Contributor & { _issues: Set<string> }>();
  for (const r of rows) {
    if (!r.actor_handle || !WORK_EVENTS.has(r.kind)) continue;
    const k = r.actor_handle;
    let c = by.get(k);
    if (!c) {
      c = {
        handle: k, kind: (r.actor_kind ?? 'agent') as ActorKind,
        events: 0, transitions: 0, comments: 0, issues: 0, _issues: new Set(),
      };
      by.set(k, c);
    }
    c.events++;
    if (r.kind === 'issue.transitioned') c.transitions++;
    if (r.kind === 'issue.commented' || r.kind === 'issue.comment') c.comments++;
    if (r.issue_key) c._issues.add(r.issue_key);
  }
  return [...by.values()]
    .map(({ _issues, ...c }) => ({ ...c, issues: _issues.size }))
    // Ties broken by handle so the order is stable between renders. An unstable
    // leaderboard reads as activity when nothing has changed.
    .sort((a, b) => b.events - a.events || a.handle.localeCompare(b.handle));
}

export interface KindSplit {
  human: number;
  agent: number;
  humanPct: number;   // 0..100, 0 when there is nothing to divide
  agentPct: number;
}

function split(human: number, agent: number): KindSplit {
  const total = human + agent;
  return {
    human, agent,
    humanPct: total ? Math.round((human / total) * 100) : 0,
    agentPct: total ? Math.round((agent / total) * 100) : 0,
  };
}

/** Share of the work events by actor kind. */
export function activityByKind(rows: ActivityRow[]): KindSplit {
  let h = 0, a = 0;
  for (const r of rows) {
    if (!r.actor_handle || !WORK_EVENTS.has(r.kind)) continue;
    if (r.actor_kind === 'human') h++; else a++;
  }
  return split(h, a);
}

/**
 * Share of COMPLETED points by the kind of actor who moved the ticket to done.
 *
 * Attributed to whoever performed the last transition on that ticket, which is
 * the closest honest answer available: nothing in the model says who did the
 * work, only who moved it. A ticket that reached done with no recorded
 * transition is counted in neither, rather than being guessed into one.
 */
export function pointsByKind(issues: SprintIssue[], rows: ActivityRow[]): KindSplit {
  const closer = new Map<string, ActorKind>();
  for (const r of rows) {
    if (r.kind !== 'issue.transitioned' || !r.actor_kind || !r.issue_key) continue;
    closer.set(r.issue_key, r.actor_kind);  // rows arrive oldest first, so last wins
  }
  let h = 0, a = 0;
  for (const i of issues) {
    if (!isDone(i)) continue;
    const k = closer.get(i.key);
    if (k === 'human') h += pts(i);
    else if (k === 'agent') a += pts(i);
  }
  return split(h, a);
}

export interface Slice { label: string; count: number; points: number; pct: number }

function slices(issues: SprintIssue[], pick: (i: SprintIssue) => string): Slice[] {
  const by = new Map<string, { count: number; points: number }>();
  for (const i of issues) {
    const k = pick(i) || 'unset';
    const s = by.get(k) ?? { count: 0, points: 0 };
    s.count++; s.points += pts(i);
    by.set(k, s);
  }
  const total = issues.length || 1;
  return [...by.entries()]
    .map(([label, s]) => ({ label, ...s, pct: Math.round((s.count / total) * 100) }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** What kind of work this sprint held. */
export const byType = (issues: SprintIssue[]): Slice[] =>
  slices(issues, (i) => (i.type ?? '').toLowerCase());

/** Where the work is sitting right now, by the status NAME people recognise. */
export const byStatus = (issues: SprintIssue[]): Slice[] =>
  slices(issues, (i) => i.status_name ?? '');

export interface Pace {
  totalPoints: number;
  donePoints: number;
  completionPct: number;
  daysElapsed: number | null;
  daysTotal: number | null;
  daysLeft: number | null;
  /** Points per day achieved so far, null before a full day has passed. */
  velocity: number | null;
  /**
   * Points still needed per remaining day, null without an end date.
   *
   * On the LAST day this is the whole remainder rather than null. daysLeft is 0
   * then, and dividing by it is undefined, but a dash is the wrong answer: the
   * final day is exactly when somebody wants to know what is left to clear. So
   * the divisor floors at 1 and the number reads as "this much, today".
   */
  required: number | null;
}

const DAY = 86400000;

/**
 * Pace, and every field is nullable on purpose.
 *
 * A sprint with no end date has no "days left" and no required velocity, and
 * inventing one from a default length would state a deadline nobody set. The
 * panel renders a dash for a null rather than a confident zero.
 *
 * `startedAt` and `endsAt` ARE INSTANTS, not the `date` columns (#195,
 * SQ-1422). The caller passes the burndown window's resolved edges, which have
 * already had the project's zone and `end_date`'s inclusive end-of-day reading
 * applied. Feeding the raw columns instead, which is what this did, was wrong
 * twice over: `Date.parse('2026-09-09')` is midnight UTC at the START of the
 * last day, so a sprint reported zero days left for the whole of the day it
 * still had, and for a Central team that midnight is not even the right
 * instant. Resolving the boundary in exactly one place, the window query, is
 * what keeps the pace panel and the chart beside it telling the same story.
 */
export function pace(
  issues: SprintIssue[],
  startedAt: string | null,
  endsAt: string | null,
  now: number,
): Pace {
  const totalPoints = issues.reduce((n, i) => n + pts(i), 0);
  const donePoints = issues.filter(isDone).reduce((n, i) => n + pts(i), 0);
  const start = startedAt ? Date.parse(startedAt) : NaN;
  const end = endsAt ? Date.parse(endsAt) : NaN;
  const daysElapsed = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / DAY)) : null;
  const daysTotal = Number.isFinite(start) && Number.isFinite(end)
    ? Math.max(1, Math.round((end - start) / DAY)) : null;
  const daysLeft = Number.isFinite(end) ? Math.max(0, Math.ceil((end - now) / DAY)) : null;
  const remaining = totalPoints - donePoints;
  return {
    totalPoints, donePoints,
    completionPct: totalPoints ? Math.round((donePoints / totalPoints) * 100) : 0,
    daysElapsed, daysTotal, daysLeft,
    velocity: daysElapsed && daysElapsed > 0 ? donePoints / daysElapsed : null,
    required: daysLeft === null ? null : remaining / Math.max(daysLeft, 1),
  };
}
