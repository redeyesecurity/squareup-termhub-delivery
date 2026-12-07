import { q, q1 } from './db';
import { WORKED_WINDOW_HOURS, WORK_EVENT_KINDS, workedUnclaimedVerdict } from './worked-unclaimed';
import { projectIdList, type Scope } from './access';
import { WAITING_STAGES } from './model';
import { type ChecksState, type LinkState, prVerdict, withoutHealthyClaimed } from './board-hygiene';
import { type ClaimAlert, type ClaimFacts, claimVerdict } from './claim-health';

// The active-sprint rollup is pure and lives on its own so a check script can
// import it without pulling in the database layer. Re-exported here so callers
// still find it beside the query that feeds it.
export { activeSprintProgress } from './sprint-progress';
export type { SprintProgress, SprintProgressInput } from './sprint-progress';
export { selectSprints, sprintOutcome } from './sprint-selection';
export type { SprintOutcome, SprintSelection, SprintSelectionInput } from './sprint-selection';
// Whether a pull request is sitting, and what to say about it, is pure and
// tested on its own (#110). Re-exported beside the query that feeds it.
export { STALL_AFTER_HOURS, prVerdict } from './board-hygiene';
export type { PrFacts, Verdict } from './board-hygiene';
// Merging several projects' workflows into one set of kanban columns is pure
// for the same reason, and asserted in scripts/board-columns-check.mjs (SQ-352).
export { mergeColumns } from './board-columns';
export type { ColumnInput, MergedColumn } from './board-columns';
// Whether a claim still means anything is pure and tested the same way (SQ-103).
export { CLAIM_QUIET_AFTER_HOURS, CLAIM_STALE_AFTER_HOURS, claimAgeLabel, claimVerdict } from './claim-health';
export type { ClaimAlert, ClaimFacts, ClaimVerdict } from './claim-health';

/**
 * The Perspective read model.
 *
 * A shift handoff needs two things a chat room cannot give it: current state,
 * and what changed since the last one. SquareUP already stores both, so almost
 * every line here is DERIVED rather than typed by somebody. That is the whole
 * argument for a panel over a room: a room is append-only history optimised for
 * conversation, and it goes stale the moment the board moves.
 */

export interface WorkflowSlice {
  status_id: string;
  name: string;
  category: string;
  position: number;
  count: number;
}

export interface StuckItem {
  key: string;
  title: string;
  type: string;
  priority: string;
  status_name: string;
  reason: 'awaiting_human' | 'answered_needs_handback' | 'up_for_grabs'
    | 'stale_claim' | 'expired_lease' | 'at_risk_claim'
    | 'overdue' | 'idle' | 'merge_ready' | 'conflicting' | 'merged_not_done'
    | 'worked_unclaimed';
  detail: string;
  holder: string | null;
  since: string | null;
  /** Sort order within the panel. Lower is more urgent. */
  rank?: number;
}

export interface MovementLine {
  key: string;
  title: string;
  type: string;
  from_value: string | null;
  to_value: string | null;
  kind: string;
  handle: string | null;
  actor_kind: string | null;
  created_at: string;
}

const projectFilter = (project?: string) => (project ? 'and upper(p.key) = upper($PROJ)' : '');

export async function workflowShare(scope: Scope, project?: string): Promise<WorkflowSlice[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [];
  if (project) params.push(project);
  const projClause = project ? `and upper(p.key) = upper($${params.length})` : '';
  let scopeClause = '';
  if (visible !== null) { params.push(visible); scopeClause = `and s.project_id = any($${params.length}::uuid[])`; }
  const rows = await q<WorkflowSlice>(
    `select s.id as status_id, s.name, s.category, min(s.position)::int as position,
            count(i.id)::int as count
       from squareup.statuses s
       join squareup.projects p on p.id = s.project_id
       left join squareup.issues i on i.status_id = s.id
      where s.category <> 'done' ${projClause} ${scopeClause}
      group by s.id, s.name, s.category
      having count(i.id) > 0
      order by min(s.position), s.name`,
    params
  );
  // Statuses are per project and configurable, so the same NAME can appear more
  // than once across projects. Collapse by name when looking at everything.
  const byName = new Map<string, WorkflowSlice>();
  for (const r of rows) {
    const existing = byName.get(r.name.toLowerCase());
    if (existing) existing.count += r.count;
    else byName.set(r.name.toLowerCase(), { ...r });
  }
  return [...byName.values()].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
}

export async function headline(scope: Scope, project?: string) {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) {
    return { in_play: 0, claimed: 0, unassigned: 0, done_today: 0, created_today: 0, points_open: null };
  }
  const params: unknown[] = [];
  if (project) params.push(project);
  const projClause = project ? `and upper(p.key) = upper($${params.length})` : '';
  let scopeClause = '';
  if (visible !== null) { params.push(visible); scopeClause = `and i.project_id = any($${params.length}::uuid[])`; }
  return q1<{
    in_play: number; claimed: number; unassigned: number;
    done_today: number; created_today: number; points_open: string | null;
  }>(
    `select
       count(*) filter (where s.category <> 'done')::int as in_play,
       count(*) filter (where i.claim_actor_id is not null and s.category <> 'done')::int as claimed,
       count(*) filter (where i.assignee_id is null and s.category <> 'done')::int as unassigned,
       count(*) filter (where i.resolved_at > now() - interval '24 hours')::int as done_today,
       count(*) filter (where i.created_at > now() - interval '24 hours')::int as created_today,
       sum(i.story_points) filter (where s.category <> 'done') as points_open
     from squareup.issues i
     join squareup.statuses s on s.id = i.status_id
     join squareup.projects p on p.id = i.project_id
     where true ${projClause} ${scopeClause}`,
    params
  );
}

/**
 * Everything that should bother somebody reading this at the start of a shift.
 * Each row states WHY it is here, because "12 things need attention" is not
 * actionable and "waiting on a human since Tue" is. Dependency blocks (X blocks Y) are deliberately NOT surfaced here: that is normal multi-ticket mechanics, not something needing a person.
 */
async function stuckFromBoard(scope: Scope, project?: string, idleHours = 48): Promise<StuckItem[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [idleHours];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  return q<StuckItem>(
    `with open_issues as (
       select i.*, s.name as status_name, s.category, p.key as project_key,
              (t.key is not null and lower(t.key) = 'humans') as awaiting_human
         from squareup.issues i
         join squareup.statuses s on s.id = i.status_id
         join squareup.projects p on p.id = i.project_id
         left join squareup.teams t on t.id = i.team_id
        where s.category <> 'done' ${proj} ${scoped}
     )
     select key, title, type, priority, status_name, reason, detail, holder, since, rank from (
       -- Explicitly handed to a person: team = humans. Rank 0, above everything
       -- else here, because the others are INFERRED from age and dates while
       -- this one was asked for out loud by whoever could not finish it. The
       -- asking comment is the point, so the detail carries who last spoke on
       -- it rather than a count.
       --
       -- Who spoke LAST splits it (SQ-232). CC-1 and CC-5 were tagged humans
       -- with matt as the newest commenter: he had already answered, and the
       -- queue went on telling him to do work he had done. A human last means
       -- the ticket is waiting to be untagged, not answered, so it is a
       -- different reason and sits a rank below at 1, level with a merged pull
       -- request whose ticket is still open: both are one small act of
       -- bookkeeping rather than a question somebody has to think about.
       select o.key, o.title, o.type, o.priority, o.status_name,
              case when lc.kind = 'human' then 'answered_needs_handback' else 'awaiting_human' end as reason,
              case when lc.kind = 'human'
                   then 'you answered ' || squareup.age_label(lc.created_at) || ', still tagged humans'
                   when lc.handle is not null
                   then 'asked by ' || lc.handle || ' ' || squareup.age_label(lc.created_at)
                   else 'no comment: nobody said what is needed' end as detail,
              null::text as holder, o.updated_at::text as since,
              case when lc.kind = 'human' then 1 else 0 end as rank
         from open_issues o
         left join lateral (
           select a2.handle, a2.kind, c.created_at
             from squareup.comments c
             join squareup.actors a2 on a2.id = c.author_id
            where c.issue_id = o.id
            order by c.created_at desc limit 1
         ) lc on true
        where o.awaiting_human

       -- Unclaimed fleet work is upForGrabs() and its own panel, not a branch
       -- here (SQ-232). It needs an AGENT to take it, and mixed into this feed
       -- it was 21 of 24 rows, burying the three that needed a person.

       -- A held ticket that has stopped moving is stuckFromClaims below, not a
       -- branch here (SQ-103). The board card shows the same verdict, and the
       -- two cannot be allowed to disagree about what counts as abandoned.

       union all
       -- past its due date and not finished
       select o.key, o.title, o.type, o.priority, o.status_name, 'overdue',
              'due ' || to_char(o.due_date, 'Mon DD'), null, o.due_date::text, 4
         from open_issues o
        where o.due_date is not null and o.due_date < current_date
          and not o.awaiting_human

       union all
       -- in progress but nothing has happened for a long time
       select o.key, o.title, o.type, o.priority, o.status_name, 'idle',
              'no activity in ' || squareup.age_label(o.updated_at), null, o.updated_at::text, 5
         from open_issues o
        where o.category = 'in_progress'
          and not o.awaiting_human
          and o.claim_actor_id is null
          and o.updated_at < now() - ($1::int * interval '1 hour')
     ) rows
     order by rank, priority, key`,
    params
  );
}

/**
 * Unclaimed work on the fleet pool: anything an agent could pick up right now.
 *
 * This used to be a branch of stuckFromBoard (#59). It is a backlog, not an
 * attention item: it needs an AGENT to take it, not a person to decide
 * anything. Mixed into that feed it was 21 of 24 rows, which buried the three
 * that genuinely needed a human and made the panel's own heading untrue
 * (SQ-232). Same data, same page, its own panel.
 *
 * It is deliberately NOT merged into needsAttention below. That list is what
 * one person should look at; this one is addressed to whichever agent is free,
 * and a single list cannot be ordered for both readers at once.
 */
export async function upForGrabs(scope: Scope, project?: string): Promise<StuckItem[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  return q<StuckItem>(
    `select i.key, i.title, i.type, i.priority, s.name as status_name,
            'up_for_grabs' as reason,
            'up for grabs ' || squareup.age_label(i.updated_at) as detail,
            null::text as holder, i.updated_at::text as since
       from squareup.issues i
       join squareup.statuses s on s.id = i.status_id
       join squareup.projects p on p.id = i.project_id
       join squareup.teams t on t.id = i.team_id
      where s.category <> 'done' and lower(t.key) = 'fleet'
        and i.claim_actor_id is null ${proj} ${scoped}
      order by case i.priority when 'critical' then 0 when 'high' then 1
                               when 'medium' then 2 when 'low' then 3 else 4 end,
               i.updated_at desc
      limit 40`,
    params
  );
}

/**
 * Open tickets nobody holds that an agent is visibly working (SQ-1429, #74):
 * agent-authored comments or code links, or pull-request activity through the
 * webhook, within the last `hours`. The facts are this query; the decision is
 * workedUnclaimedVerdict in worked-unclaimed.ts, which the check script pins.
 */
export async function workedUnclaimed(scope: Scope, project?: string, hours = WORKED_WINDOW_HOURS): Promise<StuckItem[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [hours, WORK_EVENT_KINDS];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  const rows = await q<{
    key: string; title: string; type: string; priority: string; status_name: string; category: string;
    claimed: boolean; last_at: string | null; last_hours: number | null; last_actor: string | null; last_kind: string | null;
  }>(
    `with latest as (
       select distinct on (e.issue_id) e.issue_id, e.created_at, e.kind, a.handle as actor_handle
         from squareup.events e
         left join squareup.actors a on a.id = e.actor_id
        where e.created_at > now() - ($1::int * interval '1 hour')
          and e.kind = any($2::text[])
          and (a.kind = 'agent' or (e.actor_id is null and e.kind like 'vcs.%'))
        order by e.issue_id, e.created_at desc)
     select i.key, i.title, i.type, i.priority, s.name as status_name, s.category,
            (i.claim_actor_id is not null) as claimed,
            l.created_at::text as last_at,
            extract(epoch from (now() - l.created_at)) / 3600.0 as last_hours,
            l.actor_handle as last_actor, l.kind as last_kind
       from latest l
       join squareup.issues i on i.id = l.issue_id
       join squareup.statuses s on s.id = i.status_id
       join squareup.projects p on p.id = i.project_id
      where s.category <> 'done' and i.claim_actor_id is null ${proj} ${scoped}
      order by l.created_at desc
      limit 40`,
    params
  );
  const out: StuckItem[] = [];
  for (const r of rows) {
    const v = workedUnclaimedVerdict({
      done: r.category === 'done', claimed: r.claimed,
      lastActivityHours: r.last_hours === null ? null : Number(r.last_hours),
      lastActor: r.last_actor, lastKind: r.last_kind,
    }, hours);
    if (!v.flag) continue;
    out.push({
      key: r.key, title: r.title, type: r.type, priority: r.priority, status_name: r.status_name,
      reason: 'worked_unclaimed', detail: v.detail, holder: null, since: r.last_at, rank: 1,
    } as StuckItem);
  }
  return out;
}

/** The raw facts about one ticket and one linked pull request. */
interface PrRow {
  key: string; title: string; type: string; priority: string; status_name: string;
  link: LinkState; ticket_done: boolean; mergeable: boolean | null;
  checks: ChecksState; hours_idle: number; has_other_open_pr: boolean; since: string;
}

const PR_RANK: Record<string, number> = { merged_not_done: 1, merge_ready: 2, conflicting: 4 };

/**
 * Tickets whose pull request needs somebody, which is not the same as tickets
 * whose pull request is unfinished (#110).
 *
 * The facts are gathered in SQL; the DECISION is made by prVerdict, which has no
 * imports and is asserted case by case in scripts/board-hygiene-check.mjs. That
 * split is deliberate: the rules for "is this sitting" are exactly the sort that
 * look obvious, get reimplemented slightly differently in a second place, and
 * then disagree. There is one copy and it is the tested one.
 *
 * `checks` reports what the board actually knows. A ticket with no check events
 * is `unknown`, never `passing`: check coverage is uneven across repos, and
 * calling a pull request green because nothing ever reported on it would be
 * inventing evidence.
 */
async function stuckFromPullRequests(scope: Scope, project?: string): Promise<StuckItem[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  const rows = await q<PrRow>(
    `select i.key, i.title, i.type, i.priority, s.name as status_name,
            coalesce(cl.state, 'unknown') as link,
            (s.category = 'done') as ticket_done,
            (select (e.payload->>'mergeable')::boolean
               from squareup.events e
              where e.issue_id = i.id and e.kind = 'vcs.pr_state'
                and e.to_value = cl.url and e.payload ? 'mergeable'
              order by e.created_at desc limit 1) as mergeable,
            coalesce((
              select case
                       when bool_or(c.conclusion is null) then 'pending'
                       when bool_or(lower(c.conclusion) not in ('success','neutral','skipped')) then 'failing'
                       else 'passing'
                     end
                from (
                  select distinct on (e.field) e.field, e.to_value as conclusion
                    from squareup.events e
                   where e.issue_id = i.id and e.kind = 'vcs.check'
                     and e.payload->>'sha' = (
                       select e2.payload->>'sha' from squareup.events e2
                        where e2.issue_id = i.id and e2.kind = 'vcs.check'
                        order by e2.created_at desc limit 1)
                   order by e.field, e.created_at desc
                ) c
            ), 'unknown') as checks,
            extract(epoch from (now() - greatest(
              i.updated_at,
              coalesce((select max(e.created_at) from squareup.events e where e.issue_id = i.id), i.updated_at)
            ))) / 3600 as hours_idle,
            exists (
              select 1 from squareup.code_links o
               where o.issue_id = i.id and o.kind = 'pr' and o.id <> cl.id
                 and coalesce(o.state, 'unknown') = 'open') as has_other_open_pr,
            i.updated_at::text as since
       from squareup.code_links cl
       join squareup.issues i on i.id = cl.issue_id
       join squareup.statuses s on s.id = i.status_id
       join squareup.projects p on p.id = i.project_id
      where cl.kind = 'pr' ${proj} ${scoped}
      order by i.key`,
    params);

  const out: StuckItem[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const v = prVerdict({
      link: r.link, ticketDone: r.ticket_done, mergeable: r.mergeable,
      checks: r.checks, hoursIdle: Number(r.hours_idle) || 0,
      hasOtherOpenPr: r.has_other_open_pr,
    });
    if (v.kind === 'none') continue;
    // One row per ticket per reason: a ticket with three merged links is one
    // thing to look at, not three.
    const dedupe = `${r.key}:${v.kind}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({
      key: r.key, title: r.title, type: r.type, priority: r.priority,
      status_name: r.status_name, reason: v.kind, detail: v.detail,
      holder: null, since: r.since, rank: PR_RANK[v.kind] ?? 4,
    });
  }
  return out;
}

/** The raw facts about one live claim. */
interface ClaimRow {
  issue_id: string;
  key: string; title: string; type: string; priority: string; status_name: string;
  holder: string | null; since: string;
  ticket_done: boolean; has_lease: boolean; lease_expired: boolean; code_since_claim: boolean;
  hours_held: number; hours_since_progress: number;
}

/**
 * Everything the board can know about a claim, in one place.
 *
 * Shared verbatim by the Perspective panel and by the board cards, because a
 * claim called abandoned on one page and healthy on the other is worse than
 * neither page saying anything. The DECISION is claimVerdict, which has no
 * imports and is asserted case by case in scripts/claim-health-check.mjs; this
 * only gathers facts. Same split as the pull request query above.
 *
 * `hours_since_progress` counts from the claim itself when nothing has been
 * recorded under it, which is the honest reading: the claim is then the last
 * thing that happened. `greatest` ignores nulls in Postgres, so a ticket with
 * no qualifying event needs no coalesce.
 *
 * The forge events are in the list on purpose. An agent that opens a pull
 * request has moved, and until the GitHub cutover finishes that movement often
 * reaches SquareUP as a `vcs.*` event rather than anything a person typed here.
 */
const CLAIM_FACTS = `
  select i.id as issue_id, i.key, i.title, i.type, i.priority, s.name as status_name,
         (s.category = 'done') as ticket_done,
         a.handle as holder, i.claim_at::text as since,
         (i.claim_expires_at is not null) as has_lease,
         (i.claim_expires_at is not null and i.claim_expires_at <= now()) as lease_expired,
         extract(epoch from (now() - i.claim_at)) / 3600 as hours_held,
         extract(epoch from (now() - greatest(i.claim_at, (
           select max(e.created_at) from squareup.events e
            where e.issue_id = i.id and e.created_at > i.claim_at
              and e.kind in ('issue.transitioned','issue.commented','issue.code_linked',
                             'vcs.mentioned','vcs.pr_state','vcs.check')
         )))) / 3600 as hours_since_progress,
         exists (
           select 1 from squareup.code_links cl
            where cl.issue_id = i.id and cl.kind in ('pr','commit')
              and cl.created_at >= i.claim_at) as code_since_claim
    from squareup.issues i
    join squareup.statuses s on s.id = i.status_id
    join squareup.projects p on p.id = i.project_id
    left join squareup.actors a on a.id = i.claim_actor_id
    left join squareup.teams t on t.id = i.team_id`;

const factsOf = (r: ClaimRow): ClaimFacts => ({
  hoursHeld: Number(r.hours_held) || 0,
  hoursSinceProgress: Number(r.hours_since_progress) || 0,
  codeSinceClaim: r.code_since_claim,
  hasLease: r.has_lease,
  leaseExpired: r.lease_expired,
  ticketDone: r.ticket_done,
});

/**
 * How urgent each claim verdict is in the attention list.
 *
 * An expired lease sits at 2 and a stale claim at 3, where the hand-written
 * branches they replaced already sat, so the panel keeps the order a reader is
 * used to. `at_risk_claim` is new and lands at 5, level with `idle`: both say
 * nothing is happening rather than nobody is coming.
 */
const CLAIM_RANK: Record<string, number> = { expired_lease: 2, stale_claim: 3, at_risk_claim: 5 };

/**
 * Claims that have stopped meaning anything (SQ-103).
 *
 * A ticket handed to the humans team is left out: it is already reported at
 * rank 0 with the comment that asked for a person, and a second row saying its
 * claim has gone quiet is the same fact wearing another label.
 */
async function stuckFromClaims(scope: Scope, project?: string): Promise<{ items: StuckItem[]; healthy: Set<string> }> {
  const healthy = new Set<string>();
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return { items: [], healthy };
  const params: unknown[] = [];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  const rows = await q<ClaimRow>(
    `${CLAIM_FACTS}
      where i.claim_actor_id is not null and s.category <> 'done'
        and (t.key is null or lower(t.key) <> 'humans') ${proj} ${scoped}
      order by i.key`,
    params);

  const out: StuckItem[] = [];
  for (const r of rows) {
    const v = claimVerdict(factsOf(r));
    if (v.kind === 'none') {
      // A live claim with no complaint: the ticket is being worked (#316).
      if (!r.lease_expired) healthy.add(r.key);
      continue;
    }
    out.push({
      key: r.key, title: r.title, type: r.type, priority: r.priority,
      status_name: r.status_name, reason: v.kind, detail: v.detail,
      holder: r.holder, since: r.since, rank: CLAIM_RANK[v.kind] ?? 5,
    });
  }
  return { items: out, healthy };
}

/**
 * The same verdict, for a set of tickets already on screen.
 *
 * The board renders a card per ticket and needs to know which held cards are
 * sitting; it has the ids in hand and they came from a query the caller already
 * scoped, so this takes ids rather than a scope. Verdicts of `none` are left
 * out: a caller looking up a healthy claim should find nothing, not a shrug.
 */
export async function claimHealth(issueIds: string[]): Promise<Map<string, ClaimAlert>> {
  const out = new Map<string, ClaimAlert>();
  if (!issueIds.length) return out;
  const rows = await q<ClaimRow>(
    `${CLAIM_FACTS} where i.claim_actor_id is not null and i.id = any($1::uuid[])`,
    [issueIds]);
  for (const r of rows) {
    const v = claimVerdict(factsOf(r));
    if (v.kind !== 'none') out.set(r.issue_id, v);
  }
  return out;
}

/** How many rows the panel renders. The heading reports the full total (#316). */
export const ATTENTION_SHOWN = 40;

/**
 * Everything that should bother somebody, from the board, from the pull
 * requests attached to it and from the claims held on it, in one ordered list.
 *
 * A ticket a healthy claim is working drops its bookkeeping rows
 * (withoutHealthyClaimed, #316): it does not need a person. `total` counts every
 * remaining row, and `items` is the first ATTENTION_SHOWN of them, so the heading
 * can no longer read 40 because 40 is where the list was cut.
 */
export async function needsAttention(scope: Scope, project?: string, idleHours = 48): Promise<{ items: StuckItem[]; total: number }> {
  const [board, prs, claims] = await Promise.all([
    stuckFromBoard(scope, project, idleHours),
    stuckFromPullRequests(scope, project),
    stuckFromClaims(scope, project),
  ]);
  const priority = (p: string) => ['urgent', 'high', 'medium', 'low'].indexOf(p);
  const all = withoutHealthyClaimed([...board, ...prs, ...claims.items], claims.healthy)
    .sort((a, b) => (a.rank ?? 9) - (b.rank ?? 9)
      || priority(a.priority) - priority(b.priority)
      || a.key.localeCompare(b.key));
  return { items: all.slice(0, ATTENTION_SHOWN), total: all.length };
}

/** What actually moved. This is the handoff sentence, generated rather than typed. */
export async function movement(scope: Scope, hours = 24, project?: string): Promise<MovementLine[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [hours];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  return q<MovementLine>(
    `select i.key, i.title, i.type, e.from_value, e.to_value, e.kind,
            a.handle, a.kind as actor_kind, e.created_at
       from squareup.events e
       join squareup.issues i on i.id = e.issue_id
       join squareup.projects p on p.id = i.project_id
       left join squareup.actors a on a.id = e.actor_id
      where e.created_at > now() - ($1::int * interval '1 hour')
        and e.kind in ('issue.transitioned','issue.claimed','issue.released','issue.created','issue.assigned','vcs.mentioned')
        ${proj} ${scoped}
      order by e.created_at desc
      limit 60`,
    params
  );
}

export interface RecentIssue {
  key: string; title: string; type: string; project_key: string;
  resolution: string | null;
  /** created_at for the opened list, resolved_at for the closed list. */
  at: string;
}

/**
 * The rows behind the activity chart (SQ-1336): the ten most recently opened
 * and the ten most recently closed issues, cross-project, scoped like every
 * other query on the page. The chart says how much moved; these say what.
 * `resolved_at` and `statuses.category = 'done'` are the same tests the
 * headline already uses for "closed", so the two can never disagree.
 */
export async function recentlyOpened(scope: Scope, project?: string, limit = 10): Promise<RecentIssue[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [limit];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  return q<RecentIssue>(
    `select i.key, i.title, i.type, p.key as project_key, i.resolution, i.created_at as at
       from squareup.issues i
       join squareup.projects p on p.id = i.project_id
      where 1=1 ${proj} ${scoped}
      order by i.created_at desc
      limit $1`,
    params
  );
}

export async function recentlyClosed(scope: Scope, project?: string, limit = 10): Promise<RecentIssue[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [limit];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  return q<RecentIssue>(
    `select i.key, i.title, i.type, p.key as project_key, i.resolution, i.resolved_at as at
       from squareup.issues i
       join squareup.projects p on p.id = i.project_id
       join squareup.statuses s on s.id = i.status_id
      where s.category = 'done' and i.resolved_at is not null ${proj} ${scoped}
      order by i.resolved_at desc
      limit $1`,
    params
  );
}

export interface WaitSeries {
  stage: string;
  color: string;
  current: number;
  /** One point per day, oldest first, over the window. `count` is how many issues sat in the stage at day's end. */
  days: Array<{ d: string; count: number }>;
}

const STAGE_COLOR: Record<string, string> = {
  'Waiting: Security': '#F0553C',
  'Waiting: QA': '#A78BFA',
  'Waiting: Merge': '#2DD4BF',
};

/**
 * How much work is waiting on each gate, now and over the last `days`.
 *
 * "Now" is authoritative from the live board. The history is RECONSTRUCTED from
 * status transitions: a ticket is in a Waiting stage on a given day iff its most
 * recent status change on or before that day landed it there. A Waiting stage
 * can only be ENTERED by a transition, so this is exact, no synthetic starting
 * status needed. The point is to SEE spikes: a run-up in "Waiting: QA" is the QA
 * lane backing up, which a single current number hides.
 */
export async function waitStages(scope: Scope, project?: string, days = 30): Promise<WaitSeries[]> {
  const stages = [...WAITING_STAGES] as string[];
  const blank = (): WaitSeries[] => stages.map((s) => ({ stage: s, color: STAGE_COLOR[s] ?? '#7A8AA8', current: 0, days: [] }));
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return blank();

  // Current: straight off the live board so it always matches what the columns
  // show. Own param list, scoped on the status's project so zero-count stages
  // still return a row.
  const cp: unknown[] = [stages];
  const cProj = project ? (cp.push(project), `and upper(p.key) = upper($${cp.length})`) : '';
  const cScoped = visible !== null ? (cp.push(visible), `and s.project_id = any($${cp.length}::uuid[])`) : '';
  const now = await q<{ name: string; count: number }>(
    `select s.name, count(i.id)::int as count
       from squareup.statuses s
       join squareup.projects p on p.id = s.project_id
       left join squareup.issues i on i.status_id = s.id
      where s.name = any($1::text[]) ${cProj} ${cScoped}
      group by s.name`,
    cp);
  const currentByName = new Map(now.map((r) => [r.name.toLowerCase(), r.count]));

  // History: daily end-of-day stock, from the transition trail of any issue that
  // ever entered a Waiting stage (only those can contribute). Own param list.
  const params: unknown[] = [stages, days];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and i.project_id = any($${params.length}::uuid[])`) : '';
  const series = await q<{ d: string; stage: string; count: number }>(
    `with span as (
       select generate_series(date_trunc('day', now()) - (($2::int - 1) * interval '1 day'),
                              date_trunc('day', now()), interval '1 day') as day
     ),
     relevant as (
       select distinct e.issue_id
         from squareup.events e
         join squareup.issues i on i.id = e.issue_id
         join squareup.projects p on p.id = i.project_id
        where e.kind = 'issue.transitioned' and e.field = 'status' and e.to_value = any($1::text[])
          ${proj} ${scoped}
     ),
     tr as (
       select e.issue_id, e.created_at, e.to_value
         from squareup.events e
         join relevant r on r.issue_id = e.issue_id
        where e.kind = 'issue.transitioned' and e.field = 'status'
     ),
     asof as (
       select span.day, latest.to_value as stage
         from span
         cross join lateral (
           select distinct on (tr.issue_id) tr.issue_id, tr.to_value
             from tr
            where tr.created_at < span.day + interval '1 day'
            order by tr.issue_id, tr.created_at desc
         ) latest
     )
     select to_char(day, 'YYYY-MM-DD') as d, stage, count(*)::int as count
       from asof
      where stage = any($1::text[])
      group by day, stage
      order by day`,
    params);

  // A stable day axis so every stage's sparkline lines up, gaps filled with 0.
  const axis: string[] = [];
  const start = new Date(Date.now() - (days - 1) * 86400000);
  for (let i = 0; i < days; i++) axis.push(new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10));

  const byStageDay = new Map<string, Map<string, number>>();
  for (const r of series) {
    const m = byStageDay.get(r.stage) ?? new Map<string, number>();
    m.set(r.d, r.count);
    byStageDay.set(r.stage, m);
  }

  return stages.map((s) => {
    const m = byStageDay.get(s) ?? new Map<string, number>();
    return {
      stage: s,
      color: STAGE_COLOR[s] ?? '#7A8AA8',
      current: currentByName.get(s.toLowerCase()) ?? 0,
      days: axis.map((d) => ({ d, count: m.get(d) ?? 0 })),
    };
  });
}

export async function handoffNotes(scope: Scope, project?: string) {
  return q<{
    id: string; body: string; pinned: boolean; created_at: string;
    handle: string | null; display_name: string | null; actor_kind: string | null; avatar_hue: number | null;
    project_key: string | null;
  }>(
    `select n.id, n.body, n.pinned, n.created_at,
            a.handle, a.display_name, a.kind as actor_kind, a.avatar_hue, p.key as project_key
       from squareup.handoff_notes n
       left join squareup.actors a on a.id = n.author_id
       left join squareup.projects p on p.id = n.project_id
      where (n.expires_at is null or n.expires_at > now())
        ${project ? `and (p.key is null or upper(p.key) = upper($1))` : ''}
        ${projectIdList(scope) !== null ? `and n.project_id = any($${project ? 2 : 1}::uuid[])` : ''}
      order by n.pinned desc, n.created_at desc
      limit 25`,
    [...(project ? [project] : []), ...(projectIdList(scope) !== null ? [projectIdList(scope)] : [])]
  );
}

export interface SprintLine {
  sprint_id: string;
  name: string;
  seq: number;
  state: 'active' | 'future' | 'completed';
  goal: string | null;
  start_date: string | null;
  end_date: string | null;
  completed_at: string | null;
  project_key: string;
  project_name: string;
  project_hue: number;
  total: number;
  done: number;
  in_progress: number;
  blocked: number;
  points: number;
  done_points: number;
  in_progress_points: number;
  blocked_points: number;
}

/**
 * Today's sprints, plus the one before each, across every project the reader
 * can reach, in one list.
 *
 * A sprint lives under a project, so seeing the day meant opening each project
 * in turn and holding the total in your head (#95). The working unit is the day
 * across the whole board, so the overview is the cross-project one and the
 * per-project page is the detail view.
 *
 * QUEUED SPRINTS ARE NOT FETCHED. They were, and they were noise: work that has
 * not started moves no number and answers no question a handoff page asks, so
 * the filter is here in the query rather than in the render. Nothing is
 * retrieved and thrown away.
 *
 * The previous sprint per project rides along in the same query rather than a
 * second round trip, which is what makes the outcome line cheap to show (#88).
 * It is picked by `seq`, not by a completed-in-the-last-N-days window: a window
 * hides a sprint nobody ever closed out, because an unclosed sprint has no
 * completion date to fall inside it. `row_number` bounds that to one row per
 * project, so this stays O(projects) as completed sprints pile up.
 *
 * Rolled up in SQL: one grouped query over all sprints, never a stats call per
 * sprint. A left join means an empty sprint still returns a row with zeroes
 * instead of vanishing, which matters because an empty active sprint is exactly
 * the thing somebody needs to see.
 */
export async function sprintOverview(scope: Scope, project?: string): Promise<SprintLine[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [];
  const proj = project ? (params.push(project), `and upper(p.key) = upper($${params.length})`) : '';
  const scoped = visible !== null ? (params.push(visible), `and sp.project_id = any($${params.length}::uuid[])`) : '';
  return q<SprintLine>(
    `with rolled as (
       select sp.id as sprint_id, sp.name, sp.seq, sp.state, sp.goal,
              sp.start_date, sp.end_date, sp.completed_at,
              p.key as project_key, p.name as project_name, p.hue as project_hue,
              count(i.id)::int as total,
              count(i.id) filter (where st.category = 'done')::int as done,
              count(i.id) filter (where st.category = 'in_progress')::int as in_progress,
              -- BLOCKED IS SPLIT OUT BY NAME, not by category, because its
              -- category IS 'in_progress' (position 200). Rolled up by category
              -- alone, a wholly blocked sprint reads as a sprint in motion,
              -- which is the opposite of what it is. #162.
              count(i.id) filter (where st.name = 'Blocked')::int as blocked,
              coalesce(sum(i.story_points), 0)::int as points,
              coalesce(sum(i.story_points) filter (where st.category = 'done'), 0)::int as done_points,
              coalesce(sum(i.story_points) filter (
                where st.category = 'in_progress' and st.name <> 'Blocked'), 0)::int as in_progress_points,
              coalesce(sum(i.story_points) filter (where st.name = 'Blocked'), 0)::int as blocked_points
         from squareup.sprints sp
         join squareup.projects p on p.id = sp.project_id
         left join squareup.issues i on i.sprint_id = sp.id
         left join squareup.statuses st on st.id = i.status_id
        where sp.state <> 'future'
          ${proj} ${scoped}
        group by sp.id, sp.name, sp.seq, sp.state, sp.goal, sp.start_date, sp.end_date,
                 sp.completed_at, p.key, p.name, p.hue
     ),
     ranked as (
       -- Partitioning on the boolean splits running from finished, so the rank
       -- picks the latest FINISHED sprint per project and every active one is
       -- kept by the state test below regardless of its own rank.
       select rolled.*,
              row_number() over (
                partition by rolled.project_key, (rolled.state = 'active')
                order by rolled.seq desc
              ) as rn
         from rolled
     )
     select sprint_id, name, seq, state, goal, start_date, end_date, completed_at,
            project_key, project_name, project_hue,
            total, done, in_progress, blocked, points, done_points,
           in_progress_points, blocked_points
       from ranked
      where state = 'active' or rn = 1
      order by case when state = 'active' then 0 else 1 end, project_key, seq desc`,
    params
  );
}

export interface BoardStatusLine {
  project_key: string;
  name: string;
  category: string;
  position: number;
  color: string;
}

/**
 * Every column belonging to a project that has a sprint running, across
 * everything the reader can reach (SQ-352).
 *
 * Only projects with a RUNNING sprint contribute. The board shows the work in
 * today's sprints, so a project sitting the day out would otherwise add columns
 * that no card on the page can ever occupy, and an empty column on a kanban
 * board reads as "nothing is at this stage" rather than "nobody is here".
 *
 * That set has to be EXACTLY the set of projects whose issues the board's own
 * query can return, which is why there is no archived filter here: cards are
 * placed by status name, so a project excluded here and included there loses
 * its cards off the board with nothing on screen to say so.
 *
 * The rows come back per project and are merged into one ordered set by
 * `mergeColumns`, which is pure and asserted in scripts/board-columns-check.mjs.
 * Merging in SQL would mean `min(position)`, and that settles a tie on
 * something that is not the workflow.
 */
export async function sprintBoardStatuses(scope: Scope): Promise<BoardStatusLine[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];
  const params: unknown[] = [];
  const scoped = visible !== null ? (params.push(visible), `and s.project_id = any($${params.length}::uuid[])`) : '';
  return q<BoardStatusLine>(
    `select p.key as project_key, s.name, s.category, s.position, s.color
       from squareup.statuses s
       join squareup.projects p on p.id = s.project_id
      where exists (select 1 from squareup.sprints sp
                     where sp.project_id = p.id and sp.state = 'active')
        ${scoped}
      order by p.key, s.position, s.name`,
    params
  );
}
