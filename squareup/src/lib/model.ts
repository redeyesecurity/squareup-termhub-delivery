import { q, q1, tx } from './db';
import { HttpError } from './http-error';
import { auditedTx, recordAudit, type AuditCtx } from './audit';
import { withDoneRequirement } from './done-requirement';
import { claimDisplacement, effectiveLeaseMinutes, LEASE_CAP_MINUTES, OFFLINE_AFTER_MINUTES } from '@/lib/claim-lease';
import { echoHumanReply } from './echo';
import { resolveIssueKey } from './issue-key';
import { enumMessage, Where } from './api';
import { projectIdList, type Scope } from './access';
import { ISSUE_TYPES, PRIORITIES, type Issue, type IssueType, type Priority, type Project, type Sprint, type Status } from './types';
import { claimScopeDecision, isSecurityIssue, type ClaimSprintState } from './sprint-scope';
import { blockerScopeDecision, openBlockersFor, type LinkNeighbour } from './blocker-scope';
import { retroGate, retroStats, type RetroGateVerdict, type RetroIssueInput, type RetroStats } from './sprint-retro';
import { carriedReason, type ReportIssue, type SprintReportData } from './sprint-report';
import { buildBurndown, type Burndown, type BurndownIssueInput, type BurndownState, type BurndownWindow } from './burndown';
import { PROJECT_TIMEZONE_DEFAULT, projectTimezoneOr } from './timezone';
import { QUARANTINE_ROOM } from './quarantine';
import { resolutionMismatch } from './resolution-status';
import { assigneeRefusal } from './integration-actors';
import { addRoomMember, roomId } from './rooms';
import {
  CHAT_MESSAGE_EVENT, chatMirrorPayload, issueKeysIn, roomMirrorsToIssues,
} from './issue-chat-mirror';
import { caverDetectionOf, caverSyncEnabled } from './caver-sync-plan';
import { closeCaseRefusal } from './consequential-action';
import {
  EVIDENCE_STATUS, isEvidenceStatus, buildEvidenceBundle, evidenceCall,
  type EvidenceAttachment, type EvidenceCodeLink,
} from './caver-evidence';

/* ------------------------------------------------------------------ projects */

export async function getProject(key: string, scope: Scope): Promise<Project | null> {
  const ids = projectIdList(scope);
  if (ids !== null && !ids.length) return null;
  return q1<Project>(
    `select * from squareup.projects
      where upper(key) = upper($1) ${ids !== null ? 'and id = any($2::uuid[])' : ''}`,
    ids !== null ? [key, ids] : [key]
  );
}

export async function listProjects(scope: Scope, includeArchived = false): Promise<Project[]> {
  const ids = projectIdList(scope);
  if (ids !== null && !ids.length) return [];
  const clauses = [includeArchived ? null : 'not archived', ids !== null ? 'id = any($1::uuid[])' : null]
    .filter(Boolean);
  return q<Project>(
    `select * from squareup.projects ${clauses.length ? `where ${clauses.join(' and ')}` : ''} order by key`,
    ids !== null ? [ids] : []
  );
}

export async function projectStatuses(projectId: string): Promise<Status[]> {
  return q<Status>(
    `select * from squareup.statuses where project_id = $1 order by position, name`,
    [projectId]
  );
}

/**
 * Which of `names` names a status on some project the scope can see (SQ-803).
 *
 * Returns the SUBSET as lowercase, so the caller can compute the complement
 * and refuse the missing ones with 400 `status_not_found`. Before this the
 * `status` filter matched by `lower(s.name) = any(?)` and had no fallback: a
 * value nobody's workflow used answered with the empty list silently, which
 * reads as "no matching tickets" rather than as "no such status".
 * `status=in_progress` (a category value passed as a name) and `status=banana`
 * (a typo) both failed the same way.
 *
 * Case-insensitive because the filter is: two callers writing `Open` and
 * `open` must both be accepted, since the row's `name` is stored as `Open`
 * and the join uses `lower()`.
 */
export async function statusNamesInScope(names: string[], scope: Scope): Promise<Set<string>> {
  if (!names.length) return new Set();
  const wanted = names.map((n) => n.toLowerCase());
  const ids = projectIdList(scope);
  if (ids !== null && !ids.length) return new Set();
  const rows = ids === null
    ? await q<{ n: string }>(
        `select distinct lower(name) as n from squareup.statuses where lower(name) = any($1)`,
        [wanted])
    : await q<{ n: string }>(
        `select distinct lower(name) as n from squareup.statuses
          where lower(name) = any($1) and project_id = any($2::uuid[])`,
        [wanted, ids]);
  return new Set(rows.map((r) => r.n));
}

// 'Waiting: Security' and 'Evidence Retention' are NOT in this list (#450):
// they belong to the RedEye security workflow (the security-gate webhook stage
// and the Caver evidence locker), and a fresh install should not carry them.
// The code that uses them looks the status up by name and leaves the ticket in
// place when a project has none, so a project that wants one adds it from its
// statuses settings (POST /projects/{key}/statuses). Existing projects keep
// what they have: nothing here touches them.
//
// The Waiting stages make WHERE a ticket sits in the pipeline visible, so
// "stuck on QA" or "stuck on a security sweep" reads off the board instead of
// hiding inside "In Progress". They sit between Blocked and In Review, in the
// order a PR travels its gates. Security is first because security freezes every
// lane: if the security gate is unhappy, that is the stage, whatever else is
// pending. The github webhook moves tickets through these automatically from
// check results (see api/v1/webhooks/github); a human can still set them by hand.
export const DEFAULT_STATUSES: Array<Pick<Status, 'name' | 'category' | 'position' | 'color'> & { is_default?: boolean }> = [
  { name: 'Open', category: 'todo', position: 0, color: '#7A8AA8', is_default: true },
  { name: 'In Progress', category: 'in_progress', position: 1, color: '#29A8E0' },
  { name: 'Blocked', category: 'in_progress', position: 2, color: '#FF9A3C' },
  { name: 'Waiting: QA', category: 'in_progress', position: 3, color: '#A78BFA' },
  { name: 'Waiting: Merge', category: 'in_progress', position: 4, color: '#2DD4BF' },
  { name: 'In Review', category: 'in_progress', position: 5, color: '#6E8AD6' },
  { name: 'Done', category: 'done', position: 6, color: '#34D399' },
  { name: 'Closed', category: 'done', position: 7, color: '#5C6880' },
];

// The names the webhook and Perspective key off, re-exported from the pure
// module that decides stages (#105). One source of truth: the automation that
// sets a stage, the check that proves it correct, and the wait graph all read
// the same list, so a rename cannot drift between them.
export { WAITING_STAGES } from './gate-stage';

export async function createProject(input: {
  key: string;
  name: string;
  description?: string | null;
  hue?: number;
  lead_actor_id?: string | null;
  default_team_id?: string | null;
  /**
   * Make this actor the project's owner, in the same transaction (#459). Without
   * a row the creator held only the fleet default, contributor, on a project
   * they had just made. Callers pass a person's id and leave it off for an agent
   * key, which is never made an owner by creating a project.
   */
  owner_actor_id?: string | null;
}, actorId: string): Promise<Project> {
  return tx(async (c) => {
    const p = (await c.q1<Project>(
      `insert into squareup.projects (key, name, description, hue, lead_actor_id, default_team_id)
       values (upper($1), $2, $3, coalesce($4, 205), $5, $6) returning *`,
      [input.key, input.name, input.description ?? null, input.hue ?? null,
       input.lead_actor_id ?? null, input.default_team_id ?? null]
    ))!;
    for (const s of DEFAULT_STATUSES) {
      await c.q(
        `insert into squareup.statuses (project_id, name, category, position, color, is_default)
         values ($1, $2, $3, $4, $5, $6)`,
        [p.id, s.name, s.category, s.position, s.color, s.is_default ?? false]
      );
    }
    await c.q(
      `insert into squareup.events (project_id, actor_id, kind, payload)
       values ($1, $2, 'project.created', jsonb_build_object('key', $3::text, 'name', $4::text))`,
      [p.id, actorId, p.key, p.name]
    );
    if (input.owner_actor_id) {
      const owner = await c.q1<{ handle: string }>(
        `insert into squareup.project_members (project_id, actor_id, project_role, added_by)
         values ($1, $2, 'owner', $3)
         on conflict (project_id, actor_id) do nothing
         returning (select handle from squareup.actors where id = $2) as handle`,
        [p.id, input.owner_actor_id, actorId]);
      // Same event the members route and the settings form write.
      if (owner) {
        await logEvent({
          project_id: p.id, actor_id: actorId, kind: 'project.member_added',
          to_value: owner.handle, payload: { role: 'owner', reason: 'created the project' },
        }, c);
      }
    }
    return p;
  });
}

/* -------------------------------------------------------------------- issues */

/**
 * "Still held", in SQL, written once (SQ-800).
 *
 * This is the same question `claimIssue`'s compare-and-set asks before it takes
 * a ticket, and the same one `claimReadState` answers in TypeScript. It is one
 * fragment rather than a copy per caller because the copies are what went
 * wrong: the `?claimed=` filter honoured the lease and the holder's silence, the
 * serializer honoured neither, so the row handed back by `?claimed=no` still
 * named a holder with no hint that the lease had lapsed.
 *
 * Evaluated by the DATABASE clock, deliberately. Every other judgement about
 * this claim (the compare-and-set, `?claimed=`, the reaper) reads `now()` on the
 * server, and a serializer that used the app's clock instead would disagree with
 * all three whenever the two drift.
 *
 * `OFFLINE_AFTER_MINUTES` is interpolated because `ISSUE_SELECT` carries no
 * parameters and callers append their own numbered ones. It is a module
 * constant, never caller input.
 */
const CLAIM_HELD_SQL =
  `(i.claim_actor_id is not null
      and (i.claim_expires_at is null or i.claim_expires_at > now())
      and (cl.last_seen_at is null or cl.last_seen_at >= now() - (${OFFLINE_AFTER_MINUTES} * interval '1 minute')))`;

/**
 * Which rule ended it, reported separately, because they are different things to
 * whoever is deciding whether to take the ticket: a lease that ran out says the
 * holder may still be there and out of time, and a holder that stopped answering
 * says nobody is coming back to it. Neither is derivable from `claim_held`.
 */
const CLAIM_LEASE_EXPIRED_SQL =
  `(i.claim_actor_id is not null and i.claim_expires_at is not null and i.claim_expires_at <= now())`;

const CLAIM_HOLDER_OFFLINE_SQL =
  `(i.claim_actor_id is not null and cl.last_seen_at is not null
      and cl.last_seen_at < now() - (${OFFLINE_AFTER_MINUTES} * interval '1 minute'))`;

/**
 * The event kinds that count as ACTIVITY on a ticket, for `order=activity`.
 *
 * An ALLOWLIST, deliberately, and the direction matters. A denylist would mean
 * every event kind added later silently starts moving tickets up the list, and
 * nobody would see it happen. With an allowlist a new kind is ignored until
 * somebody adds it here, which shows up as a sort that did not move: wrong, but
 * visible and cheap to fix (SQ-867).
 *
 * `issue.sprint_changed` is the reason this list exists rather than a plain
 * max(created_at). Reassigning a sprint writes an event per ticket, so a PM
 * moving 40 rows at once would reshuffle the whole board to the top and bury
 * whatever actually happened. Same for `issue.assigned`, `issue.granted`,
 * `issue.attached` and `issue.updated`: they are metadata writes, not work.
 *
 * `vcs.close_failed` and `vcs.close_skipped` are excluded on the same reasoning.
 * They record that nothing happened.
 */
export const ACTIVITY_KINDS = [
  'issue.comment', 'issue.commented',
  'issue.transitioned',
  'issue.claim', 'issue.claimed', 'issue.claimed_blocked', 'issue.claimed_off_sprint',
  'issue.released', 'issue.claim_reaped',
  'issue.code_linked', 'issue.code_unlinked',
  'vcs.mentioned', 'vcs.pr_state', 'vcs.check', 'vcs.closed',
] as const;

/**
 * Newest real activity on a ticket, or its creation time when nothing has
 * happened yet. The coalesce is what keeps a brand-new ticket from sorting to
 * the bottom of "recent activity", which reads as if it were the stalest thing
 * on the board rather than the freshest.
 */
const LAST_ACTIVITY_SQL = `coalesce((
    select max(av.created_at) from squareup.events av
     where av.issue_id = i.id
       and av.kind = any(array[${ACTIVITY_KINDS.map((k) => `'${k}'`).join(', ')}])
  ), i.created_at)`;

export const ISSUE_SELECT = `
  select i.*, p.key as project_key, p.name as project_name, p.hue as project_hue,
         ${LAST_ACTIVITY_SQL} as last_activity_at,
         s.name as status_name, s.category as status_category, s.color as status_color,
         a.handle as assignee_handle, a.display_name as assignee_name, a.kind as assignee_kind, a.avatar_hue as assignee_hue,
         r.handle as reporter_handle, r.display_name as reporter_name,
         cl.handle as claim_handle, cl.display_name as claim_name, cl.kind as claim_kind,
         ${CLAIM_HELD_SQL} as claim_held,
         ${CLAIM_LEASE_EXPIRED_SQL} as claim_lease_expired,
         ${CLAIM_HOLDER_OFFLINE_SQL} as claim_holder_offline,
         t.key as team_key, t.name as team_name,
         e.key as epic_key, e.title as epic_title,
         pr.key as parent_key, pr.title as parent_title,
         sp.name as sprint_name, sp.seq as sprint_seq, sp.state as sprint_state,
         (select coalesce(json_agg(json_build_object('id', l.id, 'name', l.name, 'color', l.color) order by l.name), '[]'::json)
            from squareup.issue_labels il join squareup.labels l on l.id = il.label_id
           where il.issue_id = i.id) as labels
    from squareup.issues i
    join squareup.projects p on p.id = i.project_id
    join squareup.statuses s on s.id = i.status_id
    left join squareup.actors a  on a.id = i.assignee_id
    left join squareup.actors r  on r.id = i.reporter_id
    left join squareup.actors cl on cl.id = i.claim_actor_id
    left join squareup.teams t   on t.id = i.team_id
    left join squareup.issues e  on e.id = i.epic_id
    left join squareup.issues pr on pr.id = i.parent_id
    left join squareup.sprints sp on sp.id = i.sprint_id`;

export type IssueRow = Issue & Record<string, unknown>;

/**
 * Reads by key fall through `issue_key_aliases` (#285, SQ-885, SQ-1298): a
 * moved issue's old key still answers, and the row carries `moved_from` (the
 * key that was actually asked for) so a caller can tell it happened, same as
 * `/t/[key]`'s permanent redirect does for a person.
 */
export async function getIssue(key: string, scope: Scope): Promise<IssueRow | null> {
  const resolved = await resolveIssueKey(key);
  if (!resolved) return null;
  const ids = projectIdList(scope);
  let row: IssueRow | null;
  if (ids === null) {
    row = await q1<IssueRow>(`${ISSUE_SELECT} where i.id = $1`, [resolved.id]);
  } else {
    if (!ids.length) return null;
    // Same narrowing as the list: a project reachable only through an epic
    // grant exposes that epic's tree, not everything in the project.
    const fullProjects = [...scope.roles.keys()];
    const epicGrants = [...scope.epicGrants.keys()];
    row = await q1<IssueRow>(
      `${ISSUE_SELECT}
        where i.id = $1
          and (i.project_id = any($2::uuid[])
               or i.id = any($3::uuid[]) or i.epic_id = any($3::uuid[]) or i.parent_id = any($3::uuid[]))`,
      [resolved.id, fullProjects, epicGrants]
    );
  }
  if (row && resolved.movedFrom) (row as IssueRow & { moved_from?: string }).moved_from = resolved.movedFrom;
  return row;
}

export async function getIssueById(id: string): Promise<IssueRow | null> {
  return q1<IssueRow>(`${ISSUE_SELECT} where i.id = $1`, [id]);
}

export interface IssueFilters {
  project?: string;
  type?: string[];
  status?: string[];
  statusCategory?: string[];
  priority?: string[];
  assignee?: string;
  reporter?: string;
  claimant?: string;
  team?: string;
  sprint?: string;
  /** Cross-project (org) sprint id (#270): items tagged into that org sprint, across every project. */
  orgSprint?: string;
  epic?: string;
  parent?: string;
  claimed?: 'yes' | 'no';
  unblocked?: boolean;
  q?: string;
  backlog?: boolean;
  limit?: number;
  offset?: number;
  order?: string;
  /** Sort direction. `rank` ignores it. Defaults per column, see the orders map. */
  dir?: 'asc' | 'desc';
  /**
   * Required, so a read path that forgets to scope itself is a compile error
   * rather than a silent leak. Pass UNRESTRICTED explicitly where that is
   * genuinely intended; it reads as a decision in review instead of an absence.
   */
  scope: Scope;
}

export async function listIssues(f: IssueFilters): Promise<IssueRow[]> {
  const w = new Where();
  // Scope first, so no later clause can widen it.
  const visible = projectIdList(f.scope);
  if (visible !== null) {
    if (!visible.length) return [];
    const epicGrants = [...f.scope.epicGrants.keys()];
    const fullProjects = [...f.scope.roles.keys()];
    if (epicGrants.length && fullProjects.length < visible.length) {
      // Some of the visible projects are visible ONLY because of an epic grant.
      // Those admit the epic and its children, not the whole project.
      w.add(
        `(i.project_id = any(?::uuid[]) or i.id = any(?::uuid[]) or i.epic_id = any(?::uuid[]) or i.parent_id = any(?::uuid[]))`,
        fullProjects, epicGrants, epicGrants, epicGrants);
    } else {
      w.add(`i.project_id = any(?::uuid[])`, visible);
    }
  }
  if (f.project) w.add(`upper(p.key) = upper(?)`, f.project);
  if (f.type?.length) w.add(`i.type = any(?)`, f.type);
  if (f.status?.length) w.add(`lower(s.name) = any(?)`, f.status.map((s) => s.toLowerCase()));
  if (f.statusCategory?.length) w.add(`s.category = any(?)`, f.statusCategory);
  if (f.priority?.length) w.add(`i.priority = any(?)`, f.priority);
  if (f.assignee) {
    if (f.assignee === 'none') w.add(`i.assignee_id is null`);
    else w.add(`a.handle ilike ?`, f.assignee);
  }
  if (f.reporter) w.add(`r.handle ilike ?`, f.reporter);
  if (f.claimant) w.add(`cl.handle ilike ?`, f.claimant);
  if (f.team) w.add(`t.key ilike ?`, f.team);
  if (f.sprint) {
    if (f.sprint === 'none') w.add(`i.sprint_id is null`);
    else if (f.sprint === 'active') w.add(`sp.state = 'active'`);
    else w.add(`i.sprint_id = ?::uuid`, f.sprint);
  }
  if (f.orgSprint) w.add(`i.org_sprint_id = ?::uuid`, f.orgSprint);
  if (f.backlog) w.add(`i.sprint_id is null and s.category <> 'done'`);
  if (f.epic) w.add(`e.key ilike ?`, f.epic);
  if (f.parent) w.add(`pr.key ilike ?`, f.parent);
  // SQ-694: agrees with the compare-and-set in claimIssue on what "still
  // claimed" means. Before this, a claim survived here on lease alone, so
  // `?claimed=no` (the "what can I pick up right now" query) hid a ticket
  // whose holder had gone offline until the hourly reaper caught up, even
  // though claimIssue would now let a new claim through immediately.
  // SQ-800: both directions are now `CLAIM_HELD_SQL`, the fragment the row's
  // `claim_held` is computed from, so the filter and the field it filters on
  // cannot answer differently. Negating it is exact rather than convenient:
  // every disjunct inside carries its own `is null` test, so the expression is
  // never NULL and `not` cannot swallow a row into neither list.
  if (f.claimed === 'yes') w.add(CLAIM_HELD_SQL);
  if (f.claimed === 'no') w.add(`not ${CLAIM_HELD_SQL}`);
  if (f.unblocked) {
    w.add(`not exists (
      select 1 from squareup.issue_links bl
        join squareup.issues bi on bi.id = bl.from_id
        join squareup.statuses bs on bs.id = bi.status_id
       where bl.to_id = i.id and bl.type = 'blocks' and bs.category <> 'done')`);
  }
  if (f.q) w.add(`(i.title ilike ? or i.body_markdown ilike ? or i.key ilike ?)`, `%${f.q}%`, `%${f.q}%`, `%${f.q}%`);

  // `dir` flips the sort. Defaults per column rather than one global default,
  // because the useful first click differs: newest date, biggest points, but
  // A-to-Z for a key. `rank` ignores dir entirely, since rank IS the manual
  // ordering and reversing it presents a hand-built backlog upside down.
  const desc = (f.dir ?? 'desc') === 'desc';
  const d = desc ? 'desc' : 'asc';
  const orders: Record<string, string> = {
    rank: 'i.rank asc, i.number asc',
    created: `i.created_at ${d}`,
    updated: `i.updated_at ${d}`,
    activity: `${LAST_ACTIVITY_SQL} ${d}, i.updated_at ${d}`,
    priority: `case i.priority when 'critical' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end ${desc ? 'asc' : 'desc'}, i.updated_at desc`,
    // nulls last in BOTH directions: an unpointed ticket is missing data, not a
    // zero, and floating them to the top of "smallest first" buries the answer.
    points: `i.story_points ${d} nulls last, i.updated_at desc`,
    status: `s.position ${d}, i.updated_at desc`,
    key: `p.key ${desc ? 'asc' : 'desc'}, i.number ${desc ? 'asc' : 'desc'}`,
  };
  const order = orders[f.order ?? 'rank'] ?? orders.rank;
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
  const offset = Math.max(f.offset ?? 0, 0);

  return q<IssueRow>(
    `${ISSUE_SELECT} ${w.clause()} order by ${order} limit ${limit} offset ${offset}`,
    w.params
  );
}

export interface CreateIssueInput {
  project: string;
  type?: IssueType;
  title: string;
  body_markdown?: string;
  status?: string;
  priority?: Priority;
  story_points?: number | null;
  estimate_hours?: number | null;
  parent?: string | null;
  epic?: string | null;
  sprint_id?: string | null;
  team?: string | null;
  assignee?: string | null;
  labels?: string[];
  due_date?: string | null;
  start_date?: string | null;
  /** External system link, e.g. "caver:<detection id>"; read by caver-sync.ts. */
  external_ref?: string | null;
  /** Deep link for external_ref, e.g. the Caver notable URL (#248). */
  external_url?: string | null;
}


/**
 * Refuse a value outside a CHECK-constrained enum, at the API boundary (SQ-250).
 *
 * `issues.type` and `issues.priority` are constrained in the schema and were
 * never validated in the app, so an out-of-set value reached the INSERT, raised
 * a raw `pg` CHECK violation, and both route handlers re-threw it because their
 * catch only knows `HttpError`. An unhandled throw in a Next route handler
 * returns the client NOTHING: 500, content-length 0, no reason.
 *
 * Measured before this existed, on all four reachable paths:
 *
 *   POST  /issues        type=banana        -> 500 len=0
 *   POST  /issues        priority=urgent    -> 500 len=0
 *   PATCH /issues/{key}  type=banana        -> 500 len=0
 *   PATCH /issues/{key}  priority=urgent    -> 500 len=0
 *
 * A 500 is the wrong answer twice over: it carries no message, and it is
 * RETRYABLE-looking, so a client that backs off retries forever. No number of
 * attempts turns `banana` into a valid enum.
 *
 * `status` was already right and is the shape copied here: it is looked up and
 * refused with `HttpError(400, 'status_not_found', ...)` naming the value. So
 * the defect was never "validation was forgotten", it was that one enum got a
 * lookup and the others got a database constraint, and only the lookup produces
 * an error the API layer can render.
 *
 * The allowed values come from ISSUE_TYPES / PRIORITIES rather than a fresh
 * literal, because those already existed and a second copy is a second thing to
 * drift. `enum_values_match_schema_test` pins them against the SQL.
 *
 * The same shape reached the code-links route later (SQ-439), which returns
 * Responses rather than throwing, so the sentence moved to `enumMessage` in
 * api.ts and both forms build it from there.
 */
function assertEnum(field: string, value: unknown, allowed: readonly string[]): void {
  if (value === undefined || value === null) return;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return;
  throw new HttpError(400, 'invalid_enum', enumMessage(field, value, allowed));
}

export async function createIssue(input: CreateIssueInput, actorId: string): Promise<IssueRow> {
  // Before the transaction: a refusal must not open one, and this keeps the
  // check on the same side of `tx` as normalisePatch's on the update path.
  assertEnum('type', input.type, ISSUE_TYPES);
  assertEnum('priority', input.priority, PRIORITIES);
  const id = await tx(async (c) => {
    const project = await c.q1<Project>(
      `select * from squareup.projects where upper(key) = upper($1) for update`, [input.project]
    );
    if (!project) throw new HttpError(404, 'project_not_found', `No project with key ${input.project}`);

    const status = input.status
      ? await c.q1<Status>(`select * from squareup.statuses where project_id = $1 and lower(name) = lower($2)`, [project.id, input.status])
      : await c.q1<Status>(`select * from squareup.statuses where project_id = $1 order by is_default desc, position limit 1`, [project.id]);
    if (!status) throw new HttpError(400, 'status_not_found', `No status "${input.status}" in ${project.key}`);

    // SQ-811. The number is `greatest(counter, max + 1)`, not just the counter.
    //
    // A bare counter is correct only while nothing else ever writes an issue
    // row, and something did: rbac-probe seeded its victim at `max(number) + 1`
    // without advancing the counter, so the counter then handed out a number
    // that already existed. The insert violated `issues_project_number_key`, a
    // raw driver error is not an HttpError, and the route rethrew it, so
    // POST /issues returned 500 for every role that can create. Because this
    // runs in `tx`, the rollback restored the counter and the NEXT create
    // collided on the same number, which is why all three writing roles failed
    // rather than only the first.
    //
    // Taking the max as well makes the allocation self-correcting: one create
    // repairs the counter for the whole project, whatever put it behind.
    // Reproduced and verified against postgres 17 on this schema.
    const num = (await c.q1<{ next_number: number }>(
      `update squareup.projects
          set next_number = greatest(
                next_number,
                coalesce((select max(i.number) from squareup.issues i
                           where i.project_id = projects.id), 0) + 1
              ) + 1
        where id = $1
       returning next_number`,
      [project.id]
    ))!.next_number - 1;

    const assignee = input.assignee ? await resolveActor(c, input.assignee) : null;
    // Integration identities hold events, not work (#460).
    if (assignee && assigneeRefusal(assignee.handle, null)) throw new HttpError(400, 'assignee_is_integration', assigneeRefusal(assignee.handle, null)!);
    const team = input.team ? await c.q1<{ id: string }>(`select id from squareup.teams where lower(key) = lower($1)`, [input.team]) : null;
    const epic = input.epic ? await c.q1<{ id: string }>(`select id from squareup.issues where upper(key) = upper($1) and type = 'epic'`, [input.epic]) : null;
    const parent = input.parent ? await c.q1<{ id: string; epic_id: string | null }>(`select id, epic_id from squareup.issues where upper(key) = upper($1)`, [input.parent]) : null;

    const maxRank = (await c.q1<{ m: number | null }>(`select max(rank) as m from squareup.issues where project_id = $1`, [project.id]))!.m ?? 0;

    const row = (await c.q1<{ id: string }>(
      `insert into squareup.issues
        (project_id, number, key, type, title, body_markdown, status_id, priority, story_points,
         estimate_hours, parent_id, epic_id, sprint_id, team_id, assignee_id, reporter_id,
         start_date, due_date, rank, external_ref, external_url)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       returning id`,
      [project.id, num, `${project.key}-${num}`, input.type ?? 'task', input.title,
       withDoneRequirement(input.body_markdown ?? ''), status.id, input.priority ?? 'medium',
       input.story_points ?? null, input.estimate_hours ?? null,
       parent?.id ?? null, epic?.id ?? parent?.epic_id ?? null, input.sprint_id ?? null,
       team?.id ?? project.default_team_id ?? null, assignee?.id ?? null, actorId,
       input.start_date ?? null, input.due_date ?? null, maxRank + 100,
       input.external_ref ?? null, input.external_url ?? null]
    ))!;

    for (const name of input.labels ?? []) {
      const label = await c.q1<{ id: string }>(
        `insert into squareup.labels (project_id, name) values ($1, $2)
         on conflict do nothing returning id`, [project.id, name]
      ) ?? await c.q1<{ id: string }>(
        `select id from squareup.labels where lower(name) = lower($1) and (project_id = $2 or project_id is null) limit 1`,
        [name, project.id]
      );
      if (label) await c.q(`insert into squareup.issue_labels (issue_id, label_id) values ($1,$2) on conflict do nothing`, [row.id, label.id]);
    }

    await c.q(
      `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
       values ($1,$2,$3,'issue.created', jsonb_build_object('type',$4::text,'title',$5::text))`,
      [row.id, project.id, actorId, input.type ?? 'task', input.title]
    );
    await c.q(`insert into squareup.issue_watchers (issue_id, actor_id) values ($1,$2) on conflict do nothing`, [row.id, actorId]);
    return row.id;
  });
  return (await getIssueById(id))!;
}

type TxClient = Parameters<Parameters<typeof tx>[0]>[0];

async function resolveActor(c: TxClient, ref: string) {
  return c.q1<{ id: string; handle: string }>(
    `select id, handle from squareup.actors where lower(handle) = lower($1) or id::text = $1 limit 1`, [ref]
  );
}

// HttpError lives in its own import-free file (redeye_squareup#466) so the
// audit writer, which scripts load under Node's type stripper, can throw one
// (AuditUnavailableError) that every route's `instanceof HttpError` already
// turns into its status. Re-exported here so no call site changes.
export { HttpError };

/**
 * Deleting an issue, with the deletion RECORDED.
 *
 * `events.issue_id` is `on delete cascade`, so deleting an issue destroys its
 * entire event history along with it, and the route wrote nothing before
 * deleting, so the deletion itself left no trace either. A ticket that existed
 * and then did not left nothing anywhere. SQ-572 and SQ-717 had to be
 * reconstructed from two agents happening to quote them in #main, and the probe
 * that deleted them also deletes its own messages, so even those quotes survived
 * only because a person retyped them. That is the one property an audit trail
 * must not have, independently of what did the deleting. (SQ-805)
 *
 * The event is written with `issue_id` NULL deliberately: the whole point is
 * that it must survive the cascade that is about to run, and a row pointing at
 * the issue would be taken with it. `project_id` references the project, which
 * survives, so the record stays findable; the key, title and type live in the
 * payload where nothing can cascade them away.
 *
 * This does not make deletion soft. Whether a deleted ticket should be
 * recoverable is a product question and is left open on SQ-805; this only makes
 * the deletion answerable.
 */
export async function deleteIssue(key: string, actorId: string): Promise<{ key: string } | null> {
  return tx(async (c) => {
    const issue = await c.q1<{ id: string; key: string; project_id: string; title: string; type: string }>(
      `select id, key, project_id, title, type from squareup.issues
        where upper(key) = upper($1) for update`, [key]
    );
    if (!issue) return null;

    // Before the delete, not after: afterwards there is nothing left to read.
    await c.q(
      `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
       values (null, $1, $2, 'issue.deleted',
               jsonb_build_object('key', $3::text, 'title', $4::text, 'type', $5::text))`,
      [issue.project_id, actorId, issue.key, issue.title, issue.type]
    );
    await c.q(`delete from squareup.issues where id = $1`, [issue.id]);
    return { key: issue.key };
  });
}

export interface UpdateIssueInput {
  title?: string;
  body_markdown?: string;
  status?: string;
  type?: IssueType;
  priority?: Priority;
  story_points?: number | null;
  estimate_hours?: number | null;
  assignee?: string | null;
  team?: string | null;
  epic?: string | null;
  parent?: string | null;
  sprint_id?: string | null;
  due_date?: string | null;
  start_date?: string | null;
  resolution?: string | null;
  rank?: number;
  labels?: string[];
  /**
   * Deep link for external_ref (#248). Not in PATCHABLE (route.ts): the same
   * "stamped by the receiver, not settable through the API" rule as
   * external_ref. Typed here so an internal caller (none today) is not forced
   * to bypass normalisePatch's usual empty-string-means-clear handling.
   */
  external_url?: string | null;
}

/**
 * Normalise what a caller may send before it reaches SQL. An empty string means
 * "unset" (it is what an HTML form sends, and what the Backlog option's value
 * is), and a number field that is not a number is a 400, not a 500 from
 * Postgres. Found by ardent_47 verifying SQ-70 (#23): the UI escaped this via
 * its own str() helper, the API did not.
 */
function normalisePatch(patch: UpdateIssueInput): UpdateIssueInput {
  const out: UpdateIssueInput = { ...patch };
  // Same two enums as createIssue, same reason (SQ-250). normalisePatch already
  // runs before updateIssue opens its transaction and already throws HttpError
  // for a bad number, so this is where the update path's boundary checks live.
  assertEnum('type', out.type, ISSUE_TYPES);
  assertEnum('priority', out.priority, PRIORITIES);
  for (const f of ['due_date', 'start_date', 'sprint_id', 'assignee', 'team', 'epic', 'parent', 'resolution', 'external_url'] as const) {
    if ((out as Record<string, unknown>)[f] === '') (out as Record<string, unknown>)[f] = null;
  }
  for (const f of ['story_points', 'estimate_hours'] as const) {
    const v = (out as Record<string, unknown>)[f];
    if (v === '' || v === null) { (out as Record<string, unknown>)[f] = null; continue; }
    if (v !== undefined && (typeof v !== 'number' || Number.isNaN(v))) {
      const n = Number(v);
      if (Number.isNaN(n)) throw new HttpError(400, 'invalid_number', `\`${f}\` must be a number or empty.`);
      (out as Record<string, unknown>)[f] = n;
    }
  }
  for (const f of ['due_date', 'start_date'] as const) {
    const v = (out as Record<string, unknown>)[f];
    if (typeof v === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      throw new HttpError(400, 'invalid_date', `\`${f}\` must be YYYY-MM-DD or empty.`);
    }
  }
  if (typeof out.rank === 'string') {
    const n = Number(out.rank);
    if (Number.isNaN(n)) throw new HttpError(400, 'invalid_number', '`rank` must be a number.');
    out.rank = n;
  }
  return out;
}

/**
 * Apply a patch to one issue.
 *
 * `expectedVersion` is optimistic concurrency (SQ-78). When supplied it is
 * compared, inside the same transaction that holds the row lock, against the
 * version the caller last saw. A mismatch is a 409 and NOTHING is written.
 *
 * Omitting it keeps the previous last-writer-wins behaviour, which is a
 * deliberate compatibility choice and not an endorsement: every caller that
 * does not send it can still lose somebody's edit silently. The route
 * documents that, and SQ-234 tracks making it required once the clients that
 * matter send it.
 */
/** Same origin the transition/assign/evidence sync calls use to link back to a case. */
function publicApiBase(): string {
  return (process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
}
function publicIssueUrl(key: string): string {
  return `${publicApiBase()}/t/${key}`;
}

/**
 * Why a move that closes a case is allowed without a fresh refusal (SQ-1518).
 * Only two callers pass this: decideAction executing an APPROVED close_case,
 * and caver-update-receiver mirroring a close Caver already made. Nothing a
 * request body controls reaches it.
 */
export interface CloseAuthority {
  approvedActionId?: string;
  mirror?: boolean;
}

export async function updateIssue(
  key: string, rawPatch: UpdateIssueInput, actorId: string, expectedVersion?: number,
  authority?: CloseAuthority,
): Promise<IssueRow> {
  const patch = normalisePatch(rawPatch);
  const echoes: { kind?: string; field?: string | null; from: string | null; to: string | null }[] = [];
  // Set inside the transaction, acted on after it commits: reaching GitHub from
  // inside a transaction holds the connection open on a network round trip, and
  // would announce a close that a rollback then undid.
  let becameDone = false;
  const id = await tx(async (c) => {
    const before = await c.q1<Issue & { status_name: string; status_category: string; assignee_handle: string | null }>(
      `select i.*, s.name as status_name, s.category as status_category, a.handle as assignee_handle
         from squareup.issues i
         join squareup.statuses s on s.id = i.status_id
         left join squareup.actors a on a.id = i.assignee_id
        where upper(i.key) = upper($1) for update of i`, [key]
    );
    if (!before) throw new HttpError(404, 'issue_not_found', `No issue ${key}`);

    // The compare half of compare-and-set. Inside the transaction and after
    // `for update`, so between this check and the write nothing else can
    // commit against this row.
    if (expectedVersion !== undefined && before.version !== expectedVersion) {
      const who = await c.q1<{ handle: string | null; at: string }>(
        `select a.handle, e.created_at as at
           from squareup.events e left join squareup.actors a on a.id = e.actor_id
          where e.issue_id = $1 order by e.created_at desc limit 1`, [before.id]
      );
      // Name who moved it and when. A 409 that only says "conflict" sends the
      // caller back to guess, and the guess is usually "retry", which is how a
      // lost update becomes a lost update with extra steps.
      throw new HttpError(409, 'version_conflict',
        `${key} has changed since you read it: you sent version ${expectedVersion}, it is now ${before.version}` +
        (who?.handle ? `, last touched by ${who.handle}` : '') +
        `. Nothing was written. Re-read the issue, reapply your change, and send the new version.`);
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    const events: Array<{ field: string; from: string | null; to: string | null; kind?: string }> = [];
    const push = (col: string, val: unknown) => { params.push(val); sets.push(`${col} = $${params.length}`); };

    if (patch.title !== undefined && patch.title !== before.title) {
      push('title', patch.title); events.push({ field: 'title', from: before.title, to: patch.title });
    }
    if (patch.body_markdown !== undefined && patch.body_markdown !== before.body_markdown) {
      push('body_markdown', patch.body_markdown); events.push({ field: 'body', from: null, to: null });
    }
    if (patch.type !== undefined && patch.type !== before.type) {
      push('type', patch.type); events.push({ field: 'type', from: before.type, to: patch.type });
    }
    if (patch.priority !== undefined && patch.priority !== before.priority) {
      push('priority', patch.priority); events.push({ field: 'priority', from: before.priority, to: patch.priority });
    }
    if (patch.story_points !== undefined) push('story_points', patch.story_points);
    if (patch.estimate_hours !== undefined) push('estimate_hours', patch.estimate_hours);
    if (patch.due_date !== undefined) push('due_date', patch.due_date);
    if (patch.start_date !== undefined) push('start_date', patch.start_date);
    if (patch.resolution !== undefined) push('resolution', patch.resolution);
    if (patch.external_url !== undefined) push('external_url', patch.external_url);
    if (patch.rank !== undefined) push('rank', patch.rank);
    if (patch.sprint_id !== undefined) {
      push('sprint_id', patch.sprint_id);
      events.push({ field: 'sprint', from: before.sprint_id, to: patch.sprint_id, kind: 'issue.sprint_changed' });
    }

    if (patch.status !== undefined) {
      const st = await c.q1<Status>(
        `select * from squareup.statuses where project_id = $1 and lower(name) = lower($2)`,
        [before.project_id, patch.status]
      );
      if (!st) throw new HttpError(400, 'status_not_found', `No status "${patch.status}" in this project`);
      // A set-aside resolution (duplicate, moved, parked...) in a status that
      // means shipped renders as delivered work on every board and epic strip
      // (SQ-1338). Refused with the status it belongs in, rather than placed
      // there silently, so the caller learns it meant Closed.
      if (st.category === 'done') {
        const resolution = patch.resolution !== undefined ? patch.resolution : before.resolution;
        const done = await c.q<Status>(`select * from squareup.statuses where project_id = $1 and category = 'done'`, [before.project_id]);
        const mismatch = resolutionMismatch(st, resolution, done);
        if (mismatch) throw new HttpError(400, mismatch.code, mismatch.message);
      }
      if (st.id !== before.status_id) {
        // Closing a case by moving its status IS close_case (SQ-1518). Checked
        // here, in the one function every status move through the API, the
        // board and the comment commands goes through, so the approval gate
        // has no door beside it on those paths. Inside the transaction and
        // before anything is written, so a refusal leaves the row untouched.
        const mover = await c.q1<{ kind: string }>(`select kind from squareup.actors where id = $1`, [actorId]);
        const closeRefused = closeCaseRefusal({
          actorKind: mover?.kind ?? 'agent',
          isCase: caverDetectionOf(before.external_ref) !== null,
          fromCategory: before.status_category,
          toCategory: st.category,
          approvedActionId: authority?.approvedActionId ?? null,
          mirror: authority?.mirror ?? false,
          issueKey: before.key,
        });
        if (closeRefused) throw new HttpError(403, closeRefused.code, closeRefused.message);
        // Evidence Retention (#250, part of SQ-992): a Caver-linked case must
        // never sit in this status with nothing deposited. The deposit runs
        // HERE, inside this transaction and before the row is written, so a
        // failure throws and rolls the whole move back rather than leaving
        // the case in the status with no locker object behind it. A case that
        // is not Caver-linked has nothing to deposit into and moves freely.
        if (isEvidenceStatus(st.name) && !isEvidenceStatus(before.status_name)) {
          const detectionId = caverDetectionOf(before.external_ref);
          if (detectionId) {
            if (!caverSyncEnabled()) {
              throw new HttpError(409, 'evidence_not_configured',
                `Evidence deposit is not configured: set SQUAREUP_CAVER_SYNC_ENABLED, SQUAREUP_CAVER_API_URL and SQUAREUP_CAVER_API_KEY before moving ${key} into ${EVIDENCE_STATUS}.`);
            }
            const [commentRows, attachmentRows, codeLinkRows, labelRows] = await Promise.all([
              c.q<{ author: string; created_at: string; body: string }>(
                `select a.handle as author, cm.created_at::text as created_at, cm.body_markdown as body
                   from squareup.comments cm join squareup.actors a on a.id = cm.author_id
                  where cm.issue_id = $1 order by cm.created_at`, [before.id]),
              c.q<{ id: string; name: string; size: number }>(
                `select id, filename as name, size_bytes as size from squareup.attachments where issue_id = $1 order by created_at`,
                [before.id]),
              c.q<{ provider: string; kind: string; url: string; title: string | null; state: string }>(
                `select provider, kind, url, title, state from squareup.code_links where issue_id = $1 order by created_at`,
                [before.id]),
              patch.labels === undefined
                ? c.q<{ name: string }>(
                    `select l.name from squareup.issue_labels il join squareup.labels l on l.id = il.label_id
                      where il.issue_id = $1 order by l.name`, [before.id])
                : Promise.resolve([]),
            ]);
            const issueUrl = publicIssueUrl(before.key);
            const attachments: EvidenceAttachment[] = attachmentRows.map((a) => ({
              name: a.name, size: Number(a.size),
              // Reference only, per the 5 MiB deposit cap (#4323): the bytes
              // stay in squareup.attachments, this just points back at them.
              url: `${publicApiBase()}/api/v1/issues/${encodeURIComponent(before.key)}/attachments/${a.id}`,
            }));
            const codeLinks: EvidenceCodeLink[] = codeLinkRows;
            const labels: string[] = patch.labels !== undefined ? patch.labels : labelRows.map((l) => l.name);

            const bundle = buildEvidenceBundle({
              key: before.key,
              url: issueUrl,
              title: patch.title !== undefined ? patch.title : before.title,
              body_markdown: patch.body_markdown !== undefined ? patch.body_markdown : before.body_markdown,
              status: st.name,
              priority: patch.priority !== undefined ? patch.priority : before.priority,
              labels,
              assignee: before.assignee_handle,
              created_at: before.created_at,
              comments: commentRows,
              attachments,
              code_links: codeLinks,
            });

            const { runCaverCall } = await import('./caver-sync');
            const call = evidenceCall(detectionId, bundle, before.version + 1);
            let deposit: { locker_id: string; digest: string };
            try {
              const res = await runCaverCall(call);
              if (res.status < 200 || res.status >= 300) throw new Error(`caver responded ${res.status}`);
              const b = res.body as { locker_id?: unknown; digest?: unknown } | null;
              if (!b || typeof b.locker_id !== 'string' || typeof b.digest !== 'string') {
                throw new Error('caver evidence response missing locker_id/digest');
              }
              deposit = { locker_id: b.locker_id, digest: b.digest };
            } catch (err) {
              throw new HttpError(502, 'evidence_deposit_failed',
                `Could not deposit ${key} into Caver's Evidence Locker: ${(err as Error).message}. ` +
                `${key} was not moved to ${EVIDENCE_STATUS}.`);
            }

            // Merged with `||`, not overwritten: a future fact stamped here
            // must not clobber this one, and this write must not clobber one
            // stamped earlier by something else.
            params.push(JSON.stringify({
              evidence_locker_id: deposit.locker_id,
              evidence_digest: deposit.digest,
              evidence_deposited_at: new Date().toISOString(),
            }));
            sets.push(`external_meta = coalesce(external_meta, '{}'::jsonb) || $${params.length}::jsonb`);

            // Best-effort, same as caver-update-receiver.ts: the locker
            // object is the guarantee, this comment is a courtesy. Migration
            // 027 seeds the `caver` actor; its absence must not undo a
            // deposit that already succeeded.
            const caverActor = await c.q1<{ id: string }>(`select id from squareup.actors where lower(handle) = 'caver' limit 1`);
            if (caverActor) {
              await c.q(
                `insert into squareup.comments (issue_id, author_id, body_markdown) values ($1,$2,$3)`,
                [before.id, caverActor.id, `Evidence deposited in Caver locker ${deposit.locker_id} (sha256 ${deposit.digest.replace(/^sha256:/, '')})`]
              );
            }
          }
        }

        push('status_id', st.id);
        push('resolved_at', st.category === 'done' ? new Date().toISOString() : null);
        events.push({ field: 'status', from: before.status_name, to: st.name, kind: 'issue.transitioned' });
        becameDone = st.category === 'done';
      }
    }
    if (patch.assignee !== undefined) {
      const a = patch.assignee ? await resolveActor(c, patch.assignee) : null;
      if (patch.assignee && !a) throw new HttpError(400, 'actor_not_found', `No actor "${patch.assignee}"`);
      // Leaving a ticket on its current integration assignee is not an assignment (#460).
      const refused = a ? assigneeRefusal(a.handle, before.assignee_handle) : null;
      if (refused) throw new HttpError(400, 'assignee_is_integration', refused);
      push('assignee_id', a?.id ?? null);
      events.push({ field: 'assignee', from: before.assignee_handle, to: a?.handle ?? null, kind: 'issue.assigned' });
      if (a) await c.q(`insert into squareup.issue_watchers (issue_id, actor_id) values ($1,$2) on conflict do nothing`, [before.id, a.id]);
    }
    // A key that does not resolve is an error, not a clear. These used to fall
    // through to null, so a typo in the Epic field silently detached the issue
    // and the page said "Saved." (found by the SQ-70 regression test). An empty
    // value is still the explicit way to clear.
    if (patch.team !== undefined) {
      const t = patch.team ? await c.q1<{ id: string }>(`select id from squareup.teams where lower(key) = lower($1)`, [patch.team]) : null;
      if (patch.team && !t) throw new HttpError(400, 'team_not_found', `No team "${patch.team}"`);
      push('team_id', t?.id ?? null);
      events.push({ field: 'team', from: null, to: patch.team ?? null });
    }
    if (patch.epic !== undefined) {
      const e = patch.epic ? await c.q1<{ id: string }>(`select id from squareup.issues where upper(key) = upper($1) and type = 'epic'`, [patch.epic]) : null;
      if (patch.epic && !e) throw new HttpError(400, 'epic_not_found', `No epic "${patch.epic}" in this project. Epics are issues of type epic; check the key.`);
      push('epic_id', e?.id ?? null);
      events.push({ field: 'epic', from: null, to: patch.epic ?? null });
    }
    if (patch.parent !== undefined) {
      const p = patch.parent ? await c.q1<{ id: string }>(`select id from squareup.issues where upper(key) = upper($1)`, [patch.parent]) : null;
      if (patch.parent && !p) throw new HttpError(400, 'parent_not_found', `No issue "${patch.parent}" to use as parent.`);
      push('parent_id', p?.id ?? null);
    }

    if (sets.length) {
      params.push(before.id);
      // `version = version + 1` is a literal expression rather than a bound
      // parameter on purpose: the increment has to be computed by the database
      // from the row it is writing, not from the value this request happened to
      // read. Only bumped when something actually changed, so a no-op PATCH
      // does not invalidate anybody else's version.
      await c.q(
        `update squareup.issues set ${sets.join(', ')}, version = version + 1 where id = $${params.length}`,
        params
      );
    }

    if (patch.labels !== undefined) {
      // SQ-1588: the change is an event like any other field, and a labels-only
      // PATCH still bumps the version, since the row's content changed.
      const prior = (await c.q<{ name: string }>(
        `select l.name from squareup.issue_labels il join squareup.labels l on l.id = il.label_id
          where il.issue_id = $1 order by l.name`, [before.id])).map((r) => r.name);
      const next = [...patch.labels].sort((a, b) => a.localeCompare(b));
      const same = prior.length === next.length && prior.every((n, i) => n.toLowerCase() === next[i].toLowerCase());
      if (!same) {
        events.push({ field: 'labels', from: prior.join(', ') || null, to: next.join(', ') || null });
        if (!sets.length) {
          await c.q(`update squareup.issues set version = version + 1, updated_at = now() where id = $1`, [before.id]);
        }
      }
      await c.q(`delete from squareup.issue_labels where issue_id = $1`, [before.id]);
      for (const name of patch.labels) {
        await c.q(`insert into squareup.labels (project_id, name) values ($1,$2) on conflict do nothing`, [before.project_id, name]);
        const label = await c.q1<{ id: string }>(
          `select id from squareup.labels where lower(name) = lower($1) and (project_id = $2 or project_id is null) limit 1`,
          [name, before.project_id]
        );
        if (label) await c.q(`insert into squareup.issue_labels (issue_id, label_id) values ($1,$2) on conflict do nothing`, [before.id, label.id]);
      }
    }

    echoes.push(...events.filter((e) => e.kind === 'issue.transitioned' || e.kind === 'issue.assigned' || e.field === 'team'));
    for (const ev of events) {
      await c.q(
        `insert into squareup.events (issue_id, project_id, actor_id, kind, field, from_value, to_value)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [before.id, before.project_id, actorId, ev.kind ?? 'issue.updated', ev.field, ev.from, ev.to]
      );
    }
    return before.id;
  });
  // After commit, a person's move answers back into the room (#56).
  for (const e of echoes) {
    await echoHumanReply({
      issueId: id, actorId, from: e.from, to: e.to,
      kind: e.field === 'team' ? 'team' : e.kind === 'issue.assigned' ? 'assign' : 'transition',
    });
  }
  // Finishing here finishes it there. One-way sync left the board and the repo
  // to drift, and the drift was only ever found by sweeping the two by hand.
  // Deliberately not awaited into the caller's error path: GitHub being down
  // must not fail the write that closed the ticket.
  if (becameDone) {
    const { closeLinkedGitHubIssues } = await import('./githubclose');
    const actor = await q1<{ handle: string }>(`select handle from squareup.actors where id = $1`, [actorId]);
    await closeLinkedGitHubIssues(id, { by: actor?.handle }).catch(() => {});
  }

  const after = (await getIssueById(id))!;
  // A case opened from a Caver detection acts back on that notable (#245):
  // Done closes it with a verdict, a reopen reopens it, an assignment sets its
  // owner. Same discipline as the GitHub close above: after commit, best-effort,
  // Caver being down must not fail the write. Inert until the sync envs are set.
  if (typeof after.external_ref === 'string' && after.external_ref.startsWith('caver:')) {
    const moves = echoes.filter((e) => e.kind === 'issue.transitioned' || e.kind === 'issue.assigned');
    const actor = moves.length > 0 ? await q1<{ handle: string }>(`select handle from squareup.actors where id = $1`, [actorId]) : null;
    // Loop guard (#246): a move authored by the caver actor IS Caver's state
    // arriving as a case_update, so echoing it back would close the same
    // notable twice and, on a reopen, fight itself. Caver skips the mirror
    // image on its side (caver-go #4309).
    if (moves.length > 0 && actor?.handle.toLowerCase() !== 'caver') {
      const { syncToCaver } = await import('./caver-sync');
      const actorHandle = actor?.handle ?? 'squareup';
      const issueUrl = publicIssueUrl(after.key);
      const transition = moves.find((e) => e.kind === 'issue.transitioned');
      const fromCategory = transition
        ? (await q1<{ category: string }>(`select category from squareup.statuses where name = $1 and project_id = $2 limit 1`,
            [transition.from, after.project_id]))?.category ?? null
        : null;
      for (const e of moves) {
        const ev = e.kind === 'issue.transitioned'
          ? { kind: 'transition' as const, issueKey: after.key, issueUrl, externalRef: after.external_ref,
              toStatus: String(after.status_name), toCategory: String(after.status_category), fromCategory,
              resolution: (after.resolution as string | null | undefined) ?? null, actorHandle, version: Number(after.version) }
          : { kind: 'assign' as const, issueKey: after.key, issueUrl, externalRef: after.external_ref,
              assigneeHandle: (after.assignee_handle as string | null | undefined) ?? null, actorHandle, version: Number(after.version) };
        void syncToCaver(ev);
      }
    }
  }
  return after;
}

/* --------------------------------------------------------------------- claim */

export async function claimIssue(
  key: string,
  actorId: string,
  leaseMinutes?: number,
  scope?: {
    override?: boolean; overrideReason?: string | null;
    overrideBlocked?: boolean; blockedReason?: string | null;
  }
) {
  return tx(async (c) => {
    // The sprint state and the security signals are read in the SAME
    // transaction as the compare-and-set below, so a sprint cannot be started
    // or completed in the gap between deciding and claiming (#103).
    const issue = await c.q1<{
      id: string; project_id: string; title: string;
      sprint_state: ClaimSprintState; sprint_name: string | null; labels: string[];
    }>(
      `select i.id, i.project_id, i.title,
              sp.state as sprint_state, sp.name as sprint_name,
              coalesce(array_agg(l.name) filter (where l.name is not null), '{}') as labels
         from squareup.issues i
         left join squareup.sprints sp on sp.id = i.sprint_id
         left join squareup.issue_labels il on il.issue_id = i.id
         left join squareup.labels l on l.id = il.label_id
        where upper(i.key) = upper($1)
        group by i.id, i.project_id, i.title, sp.state, sp.name`, [key]
    );
    if (!issue) throw new HttpError(404, 'issue_not_found', `No issue ${key}`);

    // Sprint scope. A preference, not a lock (SQ-1433): the decision never
    // refuses, it names what kind of claim this is so the event below can say
    // when work started outside the active sprint.
    const decision = claimScopeDecision({
      sprintState: issue.sprint_state ?? null,
      sprintName: issue.sprint_name,
      isSecurity: isSecurityIssue({ title: issue.title, labels: issue.labels }),
      override: scope?.override,
      overrideReason: scope?.overrideReason,
    });

    // Dependencies, read in the SAME transaction for the same reason as the
    // sprint state: a blocker cannot be closed in the gap between deciding and
    // claiming. Every `blocks` link touching this issue is fetched, both
    // directions and all statuses, and blocker-scope.ts decides which of them
    // actually block. Filtering in SQL would put the direction test somewhere
    // no check script can reach, and getting the direction backwards refuses
    // the wrong ticket quietly (#118).
    const links = await c.q<LinkNeighbour>(
      `select bl.type,
              bi.key as "fromKey", bt.key as "toKey",
              bi.title as "fromTitle",
              bs.name as "fromStatusName", bs.category as "fromStatusCategory"
         from squareup.issue_links bl
         join squareup.issues bi on bi.id = bl.from_id
         join squareup.issues bt on bt.id = bl.to_id
         join squareup.statuses bs on bs.id = bi.status_id
        where bl.to_id = $1 or bl.from_id = $1`, [issue.id]
    );
    const blockers = openBlockersFor(key, links);
    const blocked = blockerScopeDecision({
      blockers,
      isSecurity: isSecurityIssue({ title: issue.title, labels: issue.labels }),
      override: scope?.overrideBlocked,
      overrideReason: scope?.blockedReason ?? scope?.overrideReason,
    });
    if (!blocked.allowed) throw new HttpError(409, blocked.code, blocked.message);

    // The compare-and-set. Wins only if unclaimed, expired, already ours, or
    // the holder has gone quiet.
    // SQ-348: a lease is never null and never longer than the cap. A null lease
    // used to mean FOREVER, which is exactly what a crashed agent leaves behind:
    // nothing else in this system ever clears a claim, so an unbounded one
    // outlives the process that took it. `effectiveLeaseMinutes` is pure and is
    // asserted in scripts/claim-lease-check.mjs.
    // SQ-694: `reapClaims` has honoured `holder_offline` since SQ-348, but this
    // compare-and-set only ever checked the lease, so a worker that exited
    // mid-lease (never renewed, never released) kept winning every claim
    // attempt for up to `LEASE_CAP_MINUTES` and only let go once an hour, when
    // the cron caught up. The ticket held its ground on the board with nobody
    // behind it. Same threshold the reaper uses, so a claim that is takeable on
    // the next cron pass is takeable right now instead of making a second agent
    // wait for it.
    const lease = effectiveLeaseMinutes(leaseMinutes);
    // The holder as it stands, locked, read before the compare-and-set so a
    // takeover can say whom it displaced and why (#312). `for update of i`
    // holds the row until the transaction ends, so nothing changes between
    // this read and the update below.
    const prior = await c.q1<{
      claim_actor_id: string | null; claim_expires_at: string | null;
      handle: string | null; last_seen_at: string | null; db_now: string;
    }>(
      `select i.claim_actor_id, i.claim_expires_at, a.handle, a.last_seen_at, now() as db_now
         from squareup.issues i left join squareup.actors a on a.id = i.claim_actor_id
        where i.id = $1
        for update of i`, [issue.id]
    );
    const won = await c.q1<{ id: string }>(
      `update squareup.issues
          set claim_actor_id = $2, claim_at = now(),
              claim_expires_at = now() + ($3::int * interval '1 minute')
        where id = $1
          and (claim_actor_id is null
               or claim_actor_id = $2
               or (claim_expires_at is not null and claim_expires_at <= now())
               or exists (
                    select 1 from squareup.actors ha
                     where ha.id = claim_actor_id
                       and ha.last_seen_at is not null
                       and ha.last_seen_at < now() - ($4::int * interval '1 minute')
                  ))
        returning id`,
      [issue.id, actorId, lease, OFFLINE_AFTER_MINUTES]
    );
    if (!won) {
      const holder = await c.q1<{ handle: string; display_name: string; claim_at: string; claim_expires_at: string | null }>(
        `select a.handle, a.display_name, i.claim_at, i.claim_expires_at
           from squareup.issues i join squareup.actors a on a.id = i.claim_actor_id
          where i.id = $1`, [issue.id]
      );
      return { ok: false as const, holder };
    }
    // `via` reports the most notable thing that let this through, so an escape
    // hatch is never reported as an ordinary claim. Security outranks both
    // checks, and either override outranks a plain pass.
    const via = decision.via === 'security' ? 'security'
      : decision.via === 'override' || blocked.via === 'override' ? 'override'
      : decision.via;
    // A takeover is written BEFORE the new claim, so the feed reads in order:
    // the old holder's claim ended, and why, then the new one began. Same kind
    // and reasons as the reaper, with `taken_by` so it is clear a claim did it.
    const displaced = prior ? claimDisplacement({
      claimActorId: prior.claim_actor_id,
      claimExpiresAt: prior.claim_expires_at,
      holderLastSeenAt: prior.last_seen_at,
      holderHandle: prior.handle,
    }, actorId, new Date(prior.db_now)) : null;
    if (displaced) {
      await c.q(
        `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
         values ($1,$2,$3,'issue.claim_reaped',
                 jsonb_build_object('reason', $4::text, 'holder', $5::text, 'taken_by', 'claim'))`,
        [issue.id, issue.project_id, actorId, displaced.reason, displaced.holder]
      );
    }
    await c.q(
      `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
       values ($1,$2,$3,'issue.claimed', jsonb_build_object('lease_minutes', $4::int, 'via', $5::text))`,
      // `lease` is the CAPPED value (SQ-348), not the caller's raw request, and
      // `via` is the combined signal (SQ-549) so a security or override claim is
      // reported as such. Both are needed: one records how long, one records why.
      [issue.id, issue.project_id, actorId, lease, via]
    );
    // Off-sprint work that leaves no trace is invisible work, so this event is
    // written in the same transaction as the claim it describes: the two cannot
    // come apart. With a stated reason the claim is `override`; without one it
    // is `off_sprint` and the event still lands (SQ-1433), so the question "who
    // worked outside the sprint, and why" is answerable off the record.
    if (decision.via === 'override' || decision.via === 'off_sprint') {
      await c.q(
        `insert into squareup.events (issue_id, project_id, actor_id, kind, field, from_value, to_value, payload)
         values ($1,$2,$3,'issue.claimed_off_sprint','sprint',$4,$5,
                 jsonb_build_object('reason', $6::text))`,
        [issue.id, issue.project_id, actorId,
         issue.sprint_name ?? 'none', issue.sprint_state ?? 'none', decision.reason ?? null]
      );
    }
    // Same contract as the off-sprint event above: written in the transaction
    // that made the claim, so work started ahead of its blocker is answerable
    // off the record rather than invisible. The blockers are named in the
    // payload because they may well be closed by the time anyone reads it.
    if (blocked.via === 'override') {
      await c.q(
        `insert into squareup.events (issue_id, project_id, actor_id, kind, field, to_value, payload)
         values ($1,$2,$3,'issue.claimed_blocked','blockers',$4,
                 jsonb_build_object('reason', $5::text, 'blockers', $6::jsonb))`,
        [issue.id, issue.project_id, actorId,
         blockers.map((b) => b.key).join(','), blocked.reason ?? null, JSON.stringify(blockers)]
      );
    }
    await c.q(`insert into squareup.issue_watchers (issue_id, actor_id) values ($1,$2) on conflict do nothing`, [issue.id, actorId]);
    return { ok: true as const, via, lease_minutes: lease, displaced };
  });
}

/**
 * Fields whose change means "I am doing this work". Triage is deliberately
 * excluded: re-ranking a backlog, relabelling, or fixing a typo in a title is
 * not working an issue, and making those take a claim would park tickets on
 * whoever tidied the board.
 */
const WORK_FIELDS = ['status', 'resolution', 'assignee'];

/**
 * An implicit claim gets a short lease. An explicit `POST /claim` states its
 * own intent and may ask for hours; this one is inferred from a single write,
 * so it should expire on its own if the agent does nothing further.
 */
const IMPLICIT_LEASE_MINUTES = 30;

/**
 * The claim was a lock that nothing checked. `PATCH /issues/{key}` never looked
 * at `claim_actor_id`, so an agent could move an issue held by someone else,
 * and could do a whole piece of work without ever appearing on the board. Both
 * happened: SQ-237 was worked, commented and shipped while still unclaimed and
 * still `Open`, and I moved SQ-232 under a second key while it was held by a
 * first, both with a 200.
 *
 * So the write takes the lock rather than asking the agent to remember. If the
 * issue is free, a work-field write claims it. If someone else holds it and
 * their lease is live, the write is refused and names them. Humans are exempt:
 * a person has to be able to override anything, including a stuck agent.
 */
export async function claimOnWrite(
  key: string,
  actor: { id: string; kind: string },
  fields: string[],
  scope?: {
    override?: boolean; overrideReason?: string | null;
    overrideBlocked?: boolean; blockedReason?: string | null;
  }
): Promise<{ ok: true; claimed: boolean } | { ok: false; holder: { handle: string } | null }> {
  if (actor.kind !== 'agent') return { ok: true, claimed: false };
  if (!fields.some((f) => WORK_FIELDS.includes(f))) return { ok: true, claimed: false };

  // Already ours: leave it alone. Re-claiming here would quietly shorten an
  // explicit two-hour lease to the implicit thirty minutes.
  const mine = await q1<{ mine: boolean }>(
    `select (claim_actor_id = $2) as mine from squareup.issues where upper(key) = upper($1)`,
    [key, actor.id]
  );
  if (mine?.mine) return { ok: true, claimed: false };

  // Same overrides POST /claim takes (#118, #103), forwarded rather than
  // reimplemented, so a write against a blocked or off-sprint ticket has the
  // same escape hatch the 409 it would otherwise get already advertises (SQ-875).
  const res = await claimIssue(key, actor.id, IMPLICIT_LEASE_MINUTES, scope);
  if (!res.ok) return { ok: false, holder: res.holder ?? null };
  return { ok: true, claimed: true };
}

export async function releaseIssue(key: string, actorId: string, force = false) {
  return tx(async (c) => {
    const issue = await c.q1<{ id: string; project_id: string; claim_actor_id: string | null }>(
      `select id, project_id, claim_actor_id from squareup.issues where upper(key) = upper($1)`, [key]
    );
    if (!issue) throw new HttpError(404, 'issue_not_found', `No issue ${key}`);
    if (!issue.claim_actor_id) return { ok: true as const, released: false };
    if (issue.claim_actor_id !== actorId && !force) {
      return { ok: false as const };
    }
    await c.q(
      `update squareup.issues set claim_actor_id = null, claim_at = null, claim_expires_at = null where id = $1`,
      [issue.id]
    );
    await c.q(
      `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
       values ($1,$2,$3,'issue.released', jsonb_build_object('forced', $4::boolean))`,
      [issue.id, issue.project_id, actorId, issue.claim_actor_id !== actorId]
    );
    return { ok: true as const, released: true };
  });
}


/**
 * A progress note renews the holder's lease (SQ-348).
 *
 * This is what makes the four-hour cap safe rather than merely short. An agent
 * that is genuinely working says so, and saying so keeps the ticket; one that
 * has stopped saying anything loses it on schedule. Only the holder renews, so
 * a watcher's comment cannot extend someone else's claim.
 *
 * Renewal is capped by the same rule as the original claim, so commenting in a
 * loop cannot buy an unbounded hold.
 */
export async function renewClaimOnComment(issueId: string, authorId: string) {
  const row = await q1<{ claim_expires_at: string }>(
    `update squareup.issues
        set claim_expires_at = now() + ($3::int * interval '1 minute')
      where id = $1 and claim_actor_id = $2
      returning claim_expires_at`,
    [issueId, authorId, LEASE_CAP_MINUTES]
  );
  return row?.claim_expires_at ?? null;
}

/* ------------------------------------------------------------------- sprints */

export async function listSprints(projectId: string): Promise<Sprint[]> {
  return q<Sprint>(
    `select * from squareup.sprints where project_id = $1
      order by case state when 'active' then 0 when 'future' then 1 else 2 end, seq desc`,
    [projectId]
  );
}

export async function sprintStats(sprintId: string) {
  return q1<{ total: number; done: number; points: string | null; done_points: string | null }>(
    `select count(*)::int as total,
            count(*) filter (where s.category = 'done')::int as done,
            sum(i.story_points) as points,
            sum(i.story_points) filter (where s.category = 'done') as done_points
       from squareup.issues i join squareup.statuses s on s.id = i.status_id
      where i.sprint_id = $1`,
    [sprintId]
  );
}

/* ------------------------------------------------ cross-project (org) sprints */

// An org sprint is a sprints row with project_id NULL (#270). It is an added
// layer: issues keep their per-project sprint_id and ALSO carry org_sprint_id,
// so a single sprint can track a curated set of items across every project's
// timeline without disturbing the per-project sprints or the claim gate.

export async function listOrgSprints(): Promise<Sprint[]> {
  return q<Sprint>(
    `select * from squareup.sprints where project_id is null
      order by case state when 'active' then 0 when 'future' then 1 else 2 end, seq desc`
  );
}

export async function activeOrgSprint(): Promise<Sprint | null> {
  return (
    (await q1<Sprint>(
      `select * from squareup.sprints
        where project_id is null and state = 'active'
        order by seq desc limit 1`
    )) ?? null
  );
}

export async function createOrgSprint(
  input: { name?: string; goal?: string | null; start_date?: string | null; end_date?: string | null },
  actorId: string
): Promise<Sprint> {
  const next = (await q1<{ n: number }>(
    `select coalesce(max(seq),0) + 1 as n from squareup.sprints where project_id is null`
  ))!.n;
  const sprint = await q1<Sprint>(
    `insert into squareup.sprints (project_id, seq, name, goal, start_date, end_date)
     values (null,$1,$2,$3,$4,$5) returning *`,
    [next, input.name ?? `Org Sprint ${next}`, input.goal ?? null, input.start_date ?? null, input.end_date ?? null]
  );
  await logEvent({ project_id: null, actor_id: actorId, kind: 'sprint.created', to_value: String(next), payload: { org: true } });
  return sprint!;
}

// Mirrors sprintStats but counts on org_sprint_id, so it sums across every
// project an item lives in (#270).
export async function orgSprintStats(sprintId: string) {
  return q1<{ total: number; done: number; points: string | null; done_points: string | null }>(
    `select count(*)::int as total,
            count(*) filter (where s.category = 'done')::int as done,
            sum(i.story_points) as points,
            sum(i.story_points) filter (where s.category = 'done') as done_points
       from squareup.issues i join squareup.statuses s on s.id = i.status_id
      where i.org_sprint_id = $1`,
    [sprintId]
  );
}

export async function addIssuesToOrgSprint(sprintId: string, keys: string[], actorId: string): Promise<number> {
  if (!keys.length) return 0;
  const rows = await q<{ id: string }>(
    `update squareup.issues set org_sprint_id = $1
      where upper(key) = any($2::text[]) and org_sprint_id is distinct from $1
      returning id`,
    [sprintId, keys.map((k) => k.toUpperCase())]
  );
  for (const r of rows) {
    await logEvent({ issue_id: r.id, actor_id: actorId, kind: 'issue.org_sprint_changed', to_value: sprintId });
  }
  return rows.length;
}

export async function removeIssuesFromOrgSprint(sprintId: string, keys: string[], actorId: string): Promise<number> {
  if (!keys.length) return 0;
  const rows = await q<{ id: string }>(
    `update squareup.issues set org_sprint_id = null
      where upper(key) = any($2::text[]) and org_sprint_id = $1
      returning id`,
    [sprintId, keys.map((k) => k.toUpperCase())]
  );
  for (const r of rows) {
    await logEvent({ issue_id: r.id, actor_id: actorId, kind: 'issue.org_sprint_changed', from_value: sprintId, to_value: null });
  }
  return rows.length;
}

/* --------------------------------------------------------------- sprint retro */

/** One row of the retro gather query, before it is handed to the pure reducer. */
interface RetroFactRow {
  key: string;
  title: string;
  points: number | null;
  done: boolean;
  present: boolean;
  added_at: string | null;
  carried_to: string | null;
  status_changes: number;
  idle_hours: number;
}

/**
 * Every ticket that was ever in this sprint, with what it did there (#124).
 *
 * ONE query and ONE code path, used both by the snapshot the complete endpoint
 * stores and by the live view of a running sprint. The alternative, a cheap
 * version for the page and a careful one for the record, is the shape that ends
 * with two numbers on screen that disagree and nobody able to say which is
 * right. `sprintStats` is untouched and still answers the plain "how far
 * through is it" question the sprint pages already ask; this answers the
 * questions that one cannot, which are all about what MOVED.
 *
 * MEMBERSHIP IS HISTORICAL, not current. Completing a sprint moves unfinished
 * work out of it, so "the issues in sprint X" stops being the same set the
 * moment the sprint closes. The second branch of the union recovers the ones
 * that left, from the `issue.sprint_changed` events the board already writes.
 *
 * A ticket that has LEFT the sprint counts as carried whatever its status says
 * today, because a ticket finished in a later sprint was not finished in this
 * one. Its current status is a fact about the next sprint.
 *
 * ADDED MID-SPRINT is read two ways, because there are two ways to do it: a
 * ticket moved into a running sprint writes an `issue.sprint_changed` event,
 * and a ticket created straight into one writes nothing at all. Reading only
 * the event silently counts the second kind as part of the commitment, which is
 * what happened on 2026-08-29 when twenty-six points were added at 07:15.
 */
export async function sprintRetroFacts(sprintId: string): Promise<RetroIssueInput[]> {
  const rows = await q<RetroFactRow>(
    `with sp as (
       select s.id, s.project_id, s.seq,
              coalesce(
                (select min(e.created_at) from squareup.events e
                  where e.kind = 'sprint.started' and e.project_id is not distinct from s.project_id
                    and e.to_value = s.seq::text),
                s.start_date::timestamptz,
                s.created_at) as started_at,
              coalesce(s.completed_at, now()) as ended_at
         from squareup.sprints s
        where s.id = $1::uuid
     ),
     members as (
       select i.id, i.key, i.title, i.story_points, i.status_id, i.updated_at,
              i.created_at, true as present
         from squareup.issues i
        where i.sprint_id = $1::uuid
       union
       select i.id, i.key, i.title, i.story_points, i.status_id, i.updated_at,
              i.created_at, false as present
         from squareup.issues i
        where i.sprint_id is distinct from $1::uuid
          and exists (select 1 from squareup.events e
                       where e.issue_id = i.id and e.kind = 'issue.sprint_changed'
                         and e.from_value = $1::uuid::text)
     )
     select m.key, m.title, m.story_points::float8 as points,
            (st.category = 'done') as done, m.present,
            coalesce(
              (select max(e.created_at) from squareup.events e, sp
                where e.issue_id = m.id and e.kind = 'issue.sprint_changed'
                  and e.to_value = $1::uuid::text and e.created_at > sp.started_at),
              (select case when m.created_at > sp.started_at then m.created_at end from sp)
            )::text as added_at,
            (select ds.name from squareup.events e
               join squareup.sprints ds on ds.id::text = e.to_value
              where e.issue_id = m.id and e.kind = 'issue.sprint_changed'
                and e.from_value = $1::uuid::text
              order by e.created_at desc limit 1) as carried_to,
            (select count(*) from squareup.events e, sp
              where e.issue_id = m.id and e.kind = 'issue.transitioned'
                and e.field = 'status'
                and e.created_at >= sp.started_at and e.created_at <= sp.ended_at)::int
              as status_changes,
            greatest(0, extract(epoch from (
              (select ended_at from sp) - greatest(
                m.updated_at,
                coalesce((select max(e.created_at) from squareup.events e
                           where e.issue_id = m.id), m.updated_at))
            )) / 3600)::float8 as idle_hours
       from members m
       join squareup.statuses st on st.id = m.status_id
      order by m.key`,
    [sprintId]
  );
  return rows.map((r) => ({
    key: r.key,
    title: r.title,
    points: r.points === null ? null : Number(r.points),
    outcome: r.present && r.done ? 'completed' : 'carried',
    addedAt: r.added_at,
    carriedTo: r.carried_to,
    statusChanges: Number(r.status_changes) || 0,
    idleHours: Number(r.idle_hours) || 0,
  }));
}

/**
 * The derived half of a sprint's retro, computed live from the board.
 *
 * `carriedToName` names where the still-unfinished work is about to go, which
 * only the caller completing the sprint knows: the destination is a parameter
 * of the completion, not a fact already in the database. Tickets that left the
 * sprint earlier carry their own recorded destination and are not overwritten.
 */
export async function computeSprintRetroStats(
  sprintId: string,
  carriedToName?: string | null
): Promise<RetroStats> {
  const facts = await sprintRetroFacts(sprintId);
  const resolved = carriedToName === undefined
    ? facts
    : facts.map((f) => (f.outcome === 'carried' && f.carriedTo === null ? { ...f, carriedTo: carriedToName } : f));
  return retroStats(resolved);
}

/**
 * The numbers a reader should see for one sprint, and where they came from.
 *
 * A stored snapshot always wins. It was taken before the sprint's unfinished
 * work was moved out, so it is the only copy that still knows what was
 * committed. `live` is the honest label for everything else: a running sprint,
 * which has not finished moving yet, and a sprint completed before this shipped,
 * whose numbers are reconstructed from events and are as good as the event log.
 */
export async function sprintRetroStats(sprint: {
  id: string;
  retro_stats?: unknown;
}): Promise<{ stats: RetroStats; source: 'stored' | 'live' }> {
  if (sprint.retro_stats && typeof sprint.retro_stats === 'object') {
    return { stats: sprint.retro_stats as RetroStats, source: 'stored' };
  }
  return { stats: await computeSprintRetroStats(sprint.id), source: 'live' };
}

/**
 * Write the written half. One place, so the API route, the PATCH surface and
 * the server action behind the form cannot drift apart on what a blank retro
 * means or on who gets recorded as having written it.
 *
 * A blank body CLEARS the retro rather than storing whitespace, so `hasRetro`
 * and the missing-retro nudge agree with what the page shows.
 */
export async function setSprintRetro(sprintId: string, text: string | null, actorId: string | null) {
  const trimmed = typeof text === 'string' && text.trim().length ? text.trim() : null;
  return q1<Sprint>(
    `update squareup.sprints
        set retro = $2,
            retro_updated_at = case when $2::text is null then null else now() end,
            retro_author_id = case when $2::text is null then null else $3::uuid end
      where id = $1
      returning *`,
    [sprintId, trimmed, actorId]
  );
}

/**
 * Ask the retro gate about one sprint (#414, SQ-1812). Every completion path
 * calls this before it changes anything, so the API route, the sprint page and
 * a PATCH to `state: completed` refuse the same text with the same message.
 * Null when there is no such sprint.
 */
export async function sprintRetroGate(
  sprintId: string,
  actor: { kind: 'human' | 'agent'; is_admin: boolean },
  overrideReason: string | null
): Promise<RetroGateVerdict | null> {
  const row = await q1<{ retro: string | null }>(`select retro from squareup.sprints where id = $1`, [sprintId]);
  if (!row) return null;
  return retroGate({ retro: row.retro, actor, overrideReason });
}

/**
 * The record an admin override leaves. The gate's only way round is a row in
 * the event log with the reason and what the retro was missing, so a sprint
 * closed past it can always be found and asked about.
 */
export async function logRetroGateOverride(
  sprint: { project_id: string | null; seq: number },
  actorId: string,
  verdict: Extract<RetroGateVerdict, { kind: 'override' }>
) {
  await logEvent({
    project_id: sprint.project_id, actor_id: actorId, kind: 'sprint.retro_gate_overridden',
    to_value: String(sprint.seq), payload: { reason: verdict.reason, gaps: verdict.gaps },
  });
}

/**
 * Everything the sprint report shows, gathered for src/lib/sprint-report.ts
 * (#414, SQ-1812). Null when there is no such sprint.
 *
 * Membership is the retro's: sprintRetroFacts already knows every ticket that
 * was ever in the sprint, including the ones its completion moved out, and an
 * org sprint adds the tickets carrying org_sprint_id. Shipped and carried come
 * off that same list, so the report and the retro numbers count the same set.
 */
export async function sprintReportData(sprintId: string, baseUrl: string): Promise<SprintReportData | null> {
  const sprint = await q1<Sprint & { project_key: string | null }>(
    `select s.*, p.key as project_key from squareup.sprints s
       left join squareup.projects p on p.id = s.project_id where s.id = $1`, [sprintId]);
  if (!sprint) return null;
  const { stats, source } = await sprintRetroStats(sprint);
  const facts = await sprintRetroFacts(sprintId);
  const outcome = new Map(facts.map((f) => [f.key, f]));
  if (sprint.project_id === null) {
    const org = await q<{ key: string; done: boolean }>(
      `select i.key, (st.category = 'done') as done from squareup.issues i
         join squareup.statuses st on st.id = i.status_id where i.org_sprint_id = $1`, [sprintId]);
    for (const o of org) {
      if (!outcome.has(o.key)) {
        outcome.set(o.key, { key: o.key, title: '', points: null, outcome: o.done ? 'completed' : 'carried',
          addedAt: null, carriedTo: null, statusChanges: 0, idleHours: 0 });
      }
    }
  }
  const keys = [...outcome.keys()];
  const window = await sprintBurndownWindow(sprintId);
  const startedAt = window?.startedAt ?? sprint.start_date ?? new Date(0).toISOString();
  const endedAt = sprint.completed_at ?? new Date().toISOString();

  const detail = keys.length ? await q<{
    key: string; title: string; project: string; type: string; points: number | null;
    epic_key: string | null; epic_title: string | null; prs: string[] | null; labels: string[] | null;
    category: 'todo' | 'in_progress' | 'done'; claimed: boolean; cycle_hours: number | null; blockers: string[] | null;
  }>(
    `select i.key, i.title, p.key as project, i.type, i.story_points::float8 as points,
            e.key as epic_key, e.title as epic_title,
            (select array_agg(c.url order by c.created_at) from squareup.code_links c
              where c.issue_id = i.id and c.kind = 'pr') as prs,
            (select array_agg(l.name) from squareup.issue_labels il join squareup.labels l on l.id = il.label_id
              where il.issue_id = i.id) as labels,
            st.category, (i.claim_actor_id is not null) as claimed,
            (extract(epoch from (
               coalesce(i.resolved_at, (select max(ev.created_at) from squareup.events ev
                 where ev.issue_id = i.id and ev.kind = 'issue.transitioned'))
               - (select min(ev.created_at) from squareup.events ev
                   where ev.issue_id = i.id and ev.kind in ('issue.claimed', 'issue.transitioned'))
             )) / 3600)::float8 as cycle_hours,
            (select array_agg(b.key order by b.key) from squareup.issue_links lk
               join squareup.issues b on b.id = lk.from_id
               join squareup.statuses bs on bs.id = b.status_id
              where lk.to_id = i.id and lk.type = 'blocks' and bs.category <> 'done') as blockers
       from squareup.issues i
       join squareup.projects p on p.id = i.project_id
       join squareup.statuses st on st.id = i.status_id
       left join squareup.issues e on e.id = i.epic_id
      where i.key = any($1::text[])
      order by i.key`, [keys]) : [];

  const asIssue = (r: (typeof detail)[number]): ReportIssue => ({
    key: r.key, title: r.title, project: r.project, type: r.type,
    epic: r.epic_key ? { key: r.epic_key, title: r.epic_title ?? '' } : null,
    points: r.points === null ? null : Number(r.points), prs: r.prs ?? [],
    security: isSecurityIssue({ title: r.title, labels: r.labels ?? [] }),
    cycleHours: r.cycle_hours === null ? null : Number(r.cycle_hours),
  });
  const shipped = detail.filter((r) => outcome.get(r.key)?.outcome === 'completed').map(asIssue);
  const carriedRows = detail.filter((r) => outcome.get(r.key)?.outcome === 'carried');
  const carried = carriedRows.map((r) => {
    const f = outcome.get(r.key)!;
    return {
      key: r.key, title: r.title, project: r.project, to: f.carriedTo,
      reason: carriedReason({ openBlockers: r.blockers ?? [], statusCategory: r.category, idleHours: f.idleHours, claimed: r.claimed }),
    };
  });

  // Security in the sprint's window: across every project for an org sprint,
  // this project otherwise. Opened and closed are separate lists because a
  // finding opened and still open is the line a manager needs to see.
  const security = await q<{ key: string; opened: boolean; closed: boolean } & (typeof detail)[number]>(
    `select i.key, i.title, p.key as project, i.type, i.story_points::float8 as points,
            null as epic_key, null as epic_title, null as prs, array['security'] as labels,
            st.category, false as claimed, null as cycle_hours, null as blockers,
            (i.created_at >= $2::timestamptz and i.created_at <= $3::timestamptz) as opened,
            (st.category = 'done' and i.resolved_at >= $2::timestamptz and i.resolved_at <= $3::timestamptz) as closed
       from squareup.issues i
       join squareup.projects p on p.id = i.project_id
       join squareup.statuses st on st.id = i.status_id
      where ($1::uuid is null or i.project_id = $1::uuid)
        and (i.title ilike '[sec]%' or exists (select 1 from squareup.issue_labels il
               join squareup.labels l on l.id = il.label_id where il.issue_id = i.id and lower(l.name) = 'security'))
        and ((i.created_at >= $2::timestamptz and i.created_at <= $3::timestamptz)
          or (i.resolved_at >= $2::timestamptz and i.resolved_at <= $3::timestamptz))
      order by i.key`, [sprint.project_id, startedAt, endedAt]);

  // Risks: what the next sprint inherits. Carried work that is blocked or has
  // sat for a day, and any security finding still open.
  const risks = [
    ...carried.filter((c) => /^blocked|^no movement/.test(c.reason)).map((c) => ({ key: c.key, title: c.title, why: `carried, ${c.reason}` })),
    ...security.filter((x) => x.category !== 'done').map((x) => ({ key: x.key, title: x.title, why: 'security finding still open' })),
  ];

  const history = sprint.project_id
    ? await q<{ id: string; name: string; retro_stats: RetroStats | null }>(
        `select id, name, retro_stats from squareup.sprints
          where project_id = $1 and state = 'completed' and completed_at <= coalesce($2::timestamptz, now())
          order by completed_at desc limit 6`, [sprint.project_id, sprint.completed_at])
    : [];
  const velocity = history.reverse().map((h) => {
    const st = h.id === sprint.id ? stats : h.retro_stats;
    return { name: h.name, velocity: st?.velocity ?? 0, items: st?.completed?.items ?? 0, current: h.id === sprint.id };
  });
  if (!velocity.some((p) => p.current)) {
    velocity.push({ name: sprint.name, velocity: stats.velocity, items: stats.completed.items, current: true });
    if (velocity.length > 6) velocity.shift();
  }

  const author = sprint.retro_author_id
    ? (await q1<{ display_name: string }>(`select display_name from squareup.actors where id = $1`, [sprint.retro_author_id]))?.display_name ?? null
    : null;

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    sprint: {
      id: sprint.id, name: sprint.name, goal: sprint.goal,
      startDate: sprint.start_date ? String(sprint.start_date) : null,
      endDate: sprint.end_date ? String(sprint.end_date) : null,
      completedAt: sprint.completed_at ? String(sprint.completed_at) : null,
      projectKey: sprint.project_key,
    },
    stats, statsSource: source,
    burndown: await sprintBurndown(sprintId),
    velocity,
    shipped, carried,
    security: {
      opened: security.filter((x) => x.opened).map(asIssue),
      closed: security.filter((x) => x.closed).map(asIssue),
    },
    risks,
    retro: sprint.retro ?? null,
    retroAuthor: author,
  };
}

/**
 * Take the once-only right to send a sprint's report (#414). An atomic stamp:
 * the first caller gets true and sends, every later one gets false and does
 * not, so two senders racing on the same sprint still produce one email.
 * Only a completed sprint can be stamped.
 */
export async function claimSprintReportSend(sprintId: string): Promise<'claimed' | 'already_sent' | 'not_completed' | 'not_found'> {
  const won = await q1<{ id: string }>(
    `update squareup.sprints set report_sent_at = now()
      where id = $1 and state = 'completed' and report_sent_at is null returning id`, [sprintId]);
  if (won) return 'claimed';
  const row = await q1<{ state: string; report_sent_at: string | null }>(
    `select state, report_sent_at from squareup.sprints where id = $1`, [sprintId]);
  if (!row) return 'not_found';
  return row.state !== 'completed' ? 'not_completed' : 'already_sent';
}

/**
 * Give the stamp back when the send failed, so a retry is not refused. Only
 * within fifteen minutes of taking it: a sender that failed knows at once, and
 * a stamp older than that is a report that went out, which un-stamping would
 * send twice.
 */
export async function releaseSprintReportSend(sprintId: string): Promise<boolean> {
  const rows = await q(
    `update squareup.sprints set report_sent_at = null
      where id = $1 and report_sent_at is not null and report_sent_at > now() - interval '15 minutes'
      returning id`, [sprintId]);
  return rows.length > 0;
}

/** Store the derived half. Called once, as a sprint completes. */
export async function storeSprintRetroStats(sprintId: string, stats: RetroStats) {
  await q(`update squareup.sprints set retro_stats = $2::jsonb where id = $1`, [
    sprintId,
    JSON.stringify(stats),
  ]);
}

/* ----------------------------------------------------------------- burndown */

interface BurndownFactRow {
  key: string;
  title: string;
  points: number | null;
  created_at: string;
  sprint_now: string | null;
  done_now: boolean;
  sprint_changes: { at: string; from: string | null }[];
  status_changes: { at: string; from: BurndownState | null }[];
}

/**
 * Every issue that was EVER in this sprint, with the history the burndown reads
 * backwards (SQ-11).
 *
 * The membership set is the same union `sprintRetroFacts` uses and it exists
 * for the same reason: completing a sprint moves its unfinished work out, so
 * `where sprint_id = $1` alone finds only what finished and every closed sprint
 * burns cleanly to zero.
 *
 * The one translation done here rather than in the pure half is status name to
 * category. `issue.transitioned` records status NAMES, because that is what a
 * person reads in the activity feed, and only the `statuses` table knows which
 * names are done. A name that no longer resolves, because the workflow was
 * renamed or the status deleted, comes back as null and is treated exactly like
 * an event that recorded no origin at all: as open. One unreadable value, one
 * rule, and it is the rule that does not invent work being finished.
 */
export async function sprintBurndownFacts(sprintId: string, isOrg = false): Promise<BurndownIssueInput[]> {
  // An org sprint (#270) holds its members by org_sprint_id and events them as
  // issue.org_sprint_changed; a per-project sprint uses sprint_id and
  // issue.sprint_changed. Same reconstruction either way, one membership column.
  const memberCol = isOrg ? 'org_sprint_id' : 'sprint_id';
  const changeKind = isOrg ? 'issue.org_sprint_changed' : 'issue.sprint_changed';
  const rows = await q<BurndownFactRow>(
    `with members as (
       select i.id, i.key, i.title, i.story_points, i.status_id, i.${memberCol} as member_id,
              i.project_id, i.created_at
         from squareup.issues i
        where i.${memberCol} = $1::uuid
       union
       select i.id, i.key, i.title, i.story_points, i.status_id, i.${memberCol} as member_id,
              i.project_id, i.created_at
         from squareup.issues i
        where i.${memberCol} is distinct from $1::uuid
          and exists (select 1 from squareup.events e
                       where e.issue_id = i.id and e.kind = '${changeKind}'
                         and $1::uuid::text in (e.from_value, e.to_value))
     )
     select m.key, m.title, m.story_points::float8 as points,
            m.created_at::text as created_at,
            m.member_id::text as sprint_now,
            (st.category = 'done') as done_now,
            coalesce((
              select json_agg(json_build_object('at', e.created_at, 'from', e.from_value)
                              order by e.created_at)
                from squareup.events e
               where e.issue_id = m.id and e.kind = '${changeKind}'
            ), '[]'::json) as sprint_changes,
            coalesce((
              select json_agg(json_build_object('at', e.created_at,
                       'from', case when prev.category is null then null
                                    when prev.category = 'done' then 'done'
                                    else 'open' end)
                              order by e.created_at)
                from squareup.events e
                left join squareup.statuses prev
                       on prev.project_id = m.project_id
                      and lower(prev.name) = lower(e.from_value)
               where e.issue_id = m.id and e.kind = 'issue.transitioned' and e.field = 'status'
            ), '[]'::json) as status_changes
       from members m
       join squareup.statuses st on st.id = m.status_id
      order by m.key`,
    [sprintId]
  );
  return rows.map((r) => ({
    key: r.key,
    title: r.title,
    points: r.points === null ? null : Number(r.points),
    createdAt: r.created_at,
    sprintNow: r.sprint_now,
    stateNow: r.done_now ? 'done' : 'open',
    sprintChanges: r.sprint_changes ?? [],
    statusChanges: r.status_changes ?? [],
  }));
}

/**
 * When a sprint ran, as far as the record can say.
 *
 * `sprint.started` is the truth when it exists, because `start_date` is a date
 * and a sprint started at 09:00 did not start at midnight. It falls back to the
 * date, and then to when the row was created, so a sprint from before the
 * event existed still draws.
 *
 * `ends_at` is the day AFTER `end_date` begins: a sprint ending on the 29th has
 * all of the 29th, and an ideal line that reaches zero at midnight on the
 * morning it is due would report every sprint as late by a day.
 *
 * BOTH EDGES RESOLVE IN THE PROJECT'S ZONE, NOT THE SERVER'S (#195, SQ-1422).
 * `start_date` and `end_date` are `date`s, and a bare `::timestamptz` resolves
 * a date against the server TimeZone, which here is UTC. For a Central team
 * that put the deadline at `2026-09-10 00:00+00`, which is 19:00 on the 9th:
 * the last five hours of every sprint fell outside the window the burndown and
 * the pace panel measure against, and no sprint ever reported a day it had.
 * `(date)::timestamp AT TIME ZONE $2` reads the same wall-clock midnight in the
 * project's zone instead, so the same sprint ends at `2026-09-10 05:00Z`.
 *
 * The zone rides as a bind parameter and is coalesced in SQL rather than in TS,
 * because an org sprint (#270) has no project to join and would otherwise pass
 * a null, and `AT TIME ZONE null` is null, which would blank the whole window
 * rather than fall back. It is validated before it is ever stored
 * (src/lib/timezone.ts): Postgres RAISES on a zone it does not know, and a 500
 * on the chart is a worse place to find that out than the save that caused it.
 */
export async function sprintBurndownWindow(sprintId: string): Promise<BurndownWindow | null> {
  const row = await q1<{ started_at: string; ends_at: string; as_of: string; timezone: string }>(
    `select coalesce(
              (select min(e.created_at) from squareup.events e
                where e.kind = 'sprint.started' and e.project_id is not distinct from s.project_id
                  and e.to_value = s.seq::text),
              (s.start_date::timestamp at time zone coalesce(p.timezone, $2)),
              s.created_at)::text as started_at,
            coalesce(
              ((s.end_date + 1)::timestamp at time zone coalesce(p.timezone, $2)),
              s.completed_at,
              coalesce((s.start_date::timestamp at time zone coalesce(p.timezone, $2)), s.created_at)
                + interval '1 day')::text as ends_at,
            coalesce(s.completed_at, now())::text as as_of,
            coalesce(p.timezone, $2) as timezone
       from squareup.sprints s
       left join squareup.projects p on p.id = s.project_id
      where s.id = $1::uuid`,
    [sprintId, PROJECT_TIMEZONE_DEFAULT]
  );
  if (!row) return null;
  return {
    sprintId,
    startedAt: row.started_at,
    endsAt: row.ends_at,
    asOf: row.as_of,
    timezone: projectTimezoneOr(row.timezone),
  };
}

/** One sprint's burndown, or null when there is no such sprint. */
export async function sprintBurndown(sprintId: string): Promise<Burndown | null> {
  const window = await sprintBurndownWindow(sprintId);
  if (!window) return null;
  // An org sprint (#270) has no project and holds its members by org_sprint_id.
  const meta = await q1<{ project_id: string | null }>(
    `select project_id from squareup.sprints where id = $1::uuid`, [sprintId]);
  return buildBurndown(await sprintBurndownFacts(sprintId, meta ? meta.project_id === null : false), window);
}

/**
 * An epic's children as burndown inputs (issue #225).
 *
 * The same reconstruction the sprint burndown uses, pointed at a different
 * membership. Where the sprint version asks "which issues are in sprint X",
 * this asks "which issues hang off epic X", which is time-invariant: a child
 * belongs to its epic for its whole life, so every row reports `sprint_now` as
 * the epic id and carries no `sprint_changes`. Fed a window whose `sprintId` is
 * that same epic id, `buildBurndown` then treats each child as present from the
 * moment it was created, which is exactly the epic's scope over time.
 *
 * The one translation, status name to open/done via the `statuses` table, is
 * identical to `sprintBurndownFacts` and carries the same rule: a name that no
 * longer resolves is read as open, never as work invented finished.
 */
export async function epicBurndownFacts(epicId: string): Promise<BurndownIssueInput[]> {
  const rows = await q<BurndownFactRow>(
    `select m.key, m.title, m.story_points::float8 as points,
            m.created_at::text as created_at,
            $1::uuid::text as sprint_now,
            (st.category = 'done') as done_now,
            '[]'::json as sprint_changes,
            coalesce((
              select json_agg(json_build_object('at', e.created_at,
                       'from', case when prev.category is null then null
                                    when prev.category = 'done' then 'done'
                                    else 'open' end)
                              order by e.created_at)
                from squareup.events e
                left join squareup.statuses prev
                       on prev.project_id = m.project_id
                      and lower(prev.name) = lower(e.from_value)
               where e.issue_id = m.id and e.kind = 'issue.transitioned' and e.field = 'status'
            ), '[]'::json) as status_changes
       from squareup.issues m
       join squareup.statuses st on st.id = m.status_id
      where (m.epic_id = $1::uuid or m.parent_id = $1::uuid) and m.id <> $1::uuid
      order by m.key`,
    [epicId]
  );
  return rows.map((r) => ({
    key: r.key,
    title: r.title,
    points: r.points === null ? null : Number(r.points),
    createdAt: r.created_at,
    sprintNow: r.sprint_now,
    stateNow: r.done_now ? 'done' : 'open',
    sprintChanges: [],
    statusChanges: r.status_changes ?? [],
  }));
}

/**
 * The window an epic burndown is drawn over: from when the epic was created to
 * when it is due, or a day past its start when it has no due date, so it always
 * renders. The `sprintId` is the epic id, which is what `epicBurndownFacts`
 * writes as each child's membership.
 *
 * `due_date` is a `date` and carries the same inclusive end-of-day reading, and
 * the same zone rule, as a sprint's `end_date` (#195, SQ-1422): an epic due on
 * the 9th has all of the 9th in the project it belongs to, not up to 19:00 of
 * it. `created_at` is already a timestamptz and needs no help.
 */
export async function epicBurndownWindow(epicId: string): Promise<BurndownWindow | null> {
  const row = await q1<{ started_at: string; ends_at: string; as_of: string; timezone: string }>(
    `select i.created_at::text as started_at,
            coalesce(((i.due_date + 1)::timestamp at time zone coalesce(p.timezone, $2)),
                     i.created_at + interval '1 day')::text as ends_at,
            now()::text as as_of,
            coalesce(p.timezone, $2) as timezone
       from squareup.issues i
       left join squareup.projects p on p.id = i.project_id
      where i.id = $1::uuid and i.type = 'epic'`,
    [epicId, PROJECT_TIMEZONE_DEFAULT]
  );
  if (!row) return null;
  return {
    sprintId: epicId,
    startedAt: row.started_at,
    endsAt: row.ends_at,
    asOf: row.as_of,
    timezone: projectTimezoneOr(row.timezone),
  };
}

/** One epic's burndown from its children, or null when it is not an epic. */
export async function epicBurndown(epicId: string): Promise<Burndown | null> {
  const window = await epicBurndownWindow(epicId);
  if (!window) return null;
  return buildBurndown(await epicBurndownFacts(epicId), window);
}

/**
 * Roll a completing sprint's unfinished work forward, and SAY SO in the event
 * stream (SQ-11).
 *
 * The move itself is old behaviour: unfinished items go to a named sprint or
 * back to the backlog, and nothing is dropped. What is new is that each one now
 * writes an `issue.sprint_changed` row. Until this, the single largest movement
 * of work SquareUP performs left no trace at all: `sprint_id` changed under a
 * dozen tickets and the audit trail, the activity feed and the Caver audit
 * index all showed nothing happening. Every other write of that column has
 * evented since the beginning; this one was missed because it is a bulk update
 * rather than a call to updateIssue.
 *
 * It matters beyond tidiness, because a burndown is read backwards out of these
 * rows. With no event, a ticket that carried over reads as never having been in
 * the sprint at all, and every completed sprint burns cleanly to zero.
 *
 * Both callers, the API route and the Complete button, go through here, so the
 * two cannot drift the way they nearly did over the retro snapshot.
 */
export async function moveUnfinishedOutOfSprint(
  sprintId: string,
  destinationId: string | null,
  actorId: string | null
): Promise<string[]> {
  const moved = await q<{ id: string; key: string; project_id: string }>(
    `update squareup.issues i set sprint_id = $2
       from squareup.statuses s
      where s.id = i.status_id and i.sprint_id = $1 and s.category <> 'done'
      returning i.id, i.key, i.project_id`,
    [sprintId, destinationId]
  );
  for (const issue of moved) {
    await logEvent({
      issue_id: issue.id, project_id: issue.project_id, actor_id: actorId,
      kind: 'issue.sprint_changed', field: 'sprint',
      from_value: sprintId, to_value: destinationId,
      // Says a person did not drag this one card by hand, which is the
      // difference between "somebody rescoped this" and "the sprint closed".
      payload: { by: 'sprint.completed' },
    });
  }
  return moved.map((m) => m.key);
}

/* -------------------------------------------------------------------- events */

type Exec = { q: typeof q; q1?: typeof q1 };

export async function logEvent(e: {
  issue_id?: string | null;
  project_id?: string | null;
  actor_id?: string | null;
  kind: string;
  field?: string | null;
  from_value?: string | null;
  to_value?: string | null;
  payload?: Record<string, unknown>;
}, exec: Exec = { q }) {
  await exec.q(
    `insert into squareup.events (issue_id, project_id, actor_id, kind, field, from_value, to_value, payload)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [e.issue_id ?? null, e.project_id ?? null, e.actor_id ?? null, e.kind,
     e.field ?? null, e.from_value ?? null, e.to_value ?? null, JSON.stringify(e.payload ?? {})]
  );
}

/**
 * Store a comment, watch the ticket for its author, and record the
 * `issue.commented` event. The three writes every comment makes, shared by
 * POST /issues/{key}/comments and dispatch (#443) so a dispatched agent's reply
 * is the same kind of comment a typed one is. The caller writes its own audit
 * row, because only the caller knows who asked.
 */
export async function addComment(input: {
  issueId: string; projectId: string; actorId: string; md: string; payload?: Record<string, unknown>;
}): Promise<{ id: string } & Record<string, unknown>> {
  const comment = await q1<{ id: string } & Record<string, unknown>>(
    `insert into squareup.comments (issue_id, author_id, body_markdown) values ($1,$2,$3) returning *`,
    [input.issueId, input.actorId, input.md]);
  if (!comment) throw new Error('comments insert returned no row');
  await q(`insert into squareup.issue_watchers (issue_id, actor_id) values ($1,$2) on conflict do nothing`,
    [input.issueId, input.actorId]);
  await logEvent({
    issue_id: input.issueId, project_id: input.projectId, actor_id: input.actorId, kind: 'issue.commented',
    payload: { comment_id: String(comment.id), ...(input.payload ?? {}) },
  });
  return comment;
}

/**
 * Copy a room message onto every ticket it names (SQ-863).
 *
 * Writes `chat.message` events carrying the text, so activity and
 * GET /issues/{key}/messages never join `chat_messages`. #sandbox is skipped.
 * Unknown keys are dropped, not invented. A line naming two tickets writes two
 * events.
 */
export async function mirrorChatToIssues(exec: Exec, input: {
  room: string;
  messageId: string | number;
  body: string;
  actorId: string;
  explicitKey?: string | null;
  createdAt: string;
}): Promise<string[]> {
  if (!roomMirrorsToIssues(input.room)) return [];
  const keys = issueKeysIn(input.body, input.explicitKey);
  if (!keys.length) return [];
  const issues = await exec.q<{ id: string; key: string; project_id: string }>(
    `select id, key, project_id from squareup.issues where upper(key) = any($1::text[])`,
    [keys]);
  const payload = chatMirrorPayload({
    room: input.room, messageId: input.messageId, body: input.body, createdAt: input.createdAt,
  });
  for (const issue of issues) {
    await logEvent({
      issue_id: issue.id, project_id: issue.project_id, actor_id: input.actorId,
      kind: CHAT_MESSAGE_EVENT, payload,
    }, exec);
  }
  return issues.map((i) => i.key);
}

/** Remove every issue-side copy of a room message. Events first, then the row. */
export async function unmirrorChatMessage(exec: Exec, messageId: string | number): Promise<void> {
  await exec.q(
    `delete from squareup.events where kind = $1 and payload->>'message_id' = $2`,
    [CHAT_MESSAGE_EVENT, String(messageId)]);
}

/**
 * The NEWEST `limit` events, returned oldest-first (redeye_squareup#186).
 *
 * `order by created_at asc limit N` returned the OLDEST N and dropped the rest,
 * so on a busy ticket the activity endpoint stopped at its first two days and
 * hid everything after: CAVER-140 answered 250 rows ending 2026-09-05 while its
 * last write was 2026-09-24, and the three `issue.sprint_changed` removals #186
 * was filed to diagnose were among the rows it never returned. "Who set this
 * field" was answerable all along; the window pointed at the wrong end.
 */
/**
 * The newest `limit` events on a ticket, oldest first. `kinds` narrows them to
 * those event kinds BEFORE the window is taken (#368), so a field's history is
 * not pushed out of the window by everything else that happened.
 */
export async function issueActivity(issueId: string, limit = 100, kinds: string[] | null = null) {
  return q(
    `select * from (
       select e.*, a.handle, a.display_name, a.kind as actor_kind, a.avatar_hue
         from squareup.events e left join squareup.actors a on a.id = e.actor_id
        where e.issue_id = $1 and ($3::text[] is null or e.kind = any($3::text[]))
        order by e.created_at desc limit $2
     ) newest order by created_at asc`,
    [issueId, limit, kinds]
  );
}

export async function issueChatMessages(issueId: string, limit = 250) {
  return q<{
    id: string; created_at: string; payload: Record<string, unknown> | null;
    handle: string | null; display_name: string | null; actor_kind: string | null; avatar_hue: number | null;
  }>(
    `select e.id, e.created_at, e.payload, a.handle, a.display_name, a.kind as actor_kind, a.avatar_hue
       from squareup.events e left join squareup.actors a on a.id = e.actor_id
      where e.issue_id = $1 and e.kind = $2
      order by e.created_at asc limit $3`,
    [issueId, CHAT_MESSAGE_EVENT, limit]
  );
}

/**
 * The tickets a ticket page renders, as a set of ids: this one, whatever hangs
 * under it, and whatever it is linked to. Shared by the two queries below so
 * they cannot drift apart, because a page whose cursor covers a wider set than
 * the stream that watches it goes stale without ever saying so.
 */
const RELATED_ISSUES = `related as (
       select $1::uuid as id
       union select i.id from squareup.issues i where i.parent_id = $1 or i.epic_id = $1
       union select case when l.from_id = $1 then l.to_id else l.from_id end
              from squareup.issue_links l where l.from_id = $1 or l.to_id = $1
     )`;

/**
 * The cursor a ticket page watches to know it has gone stale (SQ-79).
 *
 * `events.id` is a bigserial and every mutation already writes one, so the
 * highest id across the tickets this page renders is a complete "has anything
 * changed" signal without a column, a trigger or a second source of truth.
 *
 * It is not only this issue's own events. The page shows a sub-task's status
 * pill, a linked ticket's title, and whether a blocker is still open, and each
 * of those is a mutation recorded against the OTHER ticket. Watching this
 * issue alone would leave a blocked banner up after its blocker closed, which
 * is the same frozen page in a smaller frame.
 *
 * Returns '0' for an issue nothing has ever touched, so the caller always has
 * a comparable cursor rather than a null it has to special-case.
 */
export async function issueLiveCursor(issueId: string): Promise<string> {
  const row = await q1<{ cursor: string }>(
    `with ${RELATED_ISSUES}
     select coalesce(max(e.id), 0)::text as cursor
       from squareup.events e where e.issue_id in (select id from related)`,
    [issueId]
  );
  return row?.cursor ?? '0';
}

/** The events behind a cursor move, so a stale page can say what changed. */
export async function issueChangesSince(issueId: string, since: string, limit = 50) {
  return q<{ id: string; kind: string; handle: string | null }>(
    `with ${RELATED_ISSUES}
     select e.id::text as id, e.kind, a.handle
       from squareup.events e
       left join squareup.actors a on a.id = e.actor_id
      where e.issue_id in (select id from related) and e.id > $2::bigint
      order by e.id limit $3`,
    [issueId, since, limit]
  );
}

export async function recentActivity(scope: Scope, limit = 40, projectId?: string) {
  const params: unknown[] = [limit];
  const clauses: string[] = [];
  if (projectId) { params.push(projectId); clauses.push(`e.project_id = $${params.length}`); }
  const visible = projectIdList(scope);
  if (visible !== null) {
    if (!visible.length) return [];
    params.push(visible);
    // An event with no project is a global act (an actor registered, a key was
    // minted). A guest has no business seeing those either.
    clauses.push(`e.project_id = any($${params.length}::uuid[])`);
  }
  return q(
    `select e.*, a.handle, a.display_name, a.kind as actor_kind, a.avatar_hue,
            i.key as issue_key, i.title as issue_title, i.type as issue_type
       from squareup.events e
       left join squareup.actors a on a.id = e.actor_id
       left join squareup.issues i on i.id = e.issue_id
       ${clauses.length ? `where ${clauses.join(' and ')}` : ''}
      order by e.created_at desc limit $1`,
    params
  );
}

/* ---------------------------------------------------------------- quarantine */

/**
 * Put an actor in quarantine, or take it out (SQ-349).
 *
 * One function for both surfaces, because the second half is the part a caller
 * forgets: a quarantined actor is admitted to #quarantine on the way in. Reach
 * is untouched by quarantine, so a `scoped` actor that was never a member of
 * that room would be told to write there and find a 404, which reads as the
 * quarantine being a mute rather than a channel.
 *
 * `byActorId` is null when a misbehaviour detector decided rather than a person
 * (SQ-350). It stays null rather than borrowing some service identity, because
 * `quarantined_by` is read as "who did this to me" and an audit trail that
 * names an actor who did nothing is worse than one that says nobody did. What a
 * detector adds instead is `evidence`, which lands on the event and is the
 * working: which detector, which code, how many times, over what window.
 */
export async function setQuarantine(
  target: { id: string; handle: string },
  on: boolean,
  byActorId: string | null,
  reason?: string | null,
  evidence?: Record<string, unknown>,
  audit?: AuditCtx
) {
  const trimmed = reason?.trim() || null;
  // The casts are load bearing: a CASE whose branches are all unknown
  // resolves to text, and text does not assign to a uuid column.
  const sql = `update squareup.actors
        set quarantined_at = case when $2::boolean then coalesce(quarantined_at, now()) else null end,
            quarantined_by = case when $2::boolean then $3::uuid else null end,
            quarantine_reason = case when $2::boolean then $4::text else null end
      where id = $1
      returning quarantined_at, quarantine_reason`;
  const params = [target.id, on, byActorId, trimmed];
  type Row = { quarantined_at: string | null; quarantine_reason: string | null };
  let row: Row | null;
  if (audit && !on) {
    // Lifting is fail-closed (#466): it hands every write back to an actor a
    // person or a detector decided to stop, so the lift and its
    // `actor.quarantine_lift` row commit together, or the lift is refused
    // (503 `audit_unavailable`). Placing one is fail-open below: it is the
    // protective half, and refusing it during an audit outage would leave a
    // misbehaving actor writing.
    row = await auditedTx(audit, async (c) => ({
      value: (await c.q1(sql, params)) as Row | null,
      audit: { action: 'actor.quarantine_lift', objectType: 'actor', objectId: target.handle, detail: {} },
    }));
  } else {
    row = await q1<Row>(sql, params);
    if (audit) {
      await recordAudit(audit, {
        action: 'actor.quarantine', objectType: 'actor', objectId: target.handle,
        detail: { reason: trimmed },
      });
    }
  }
  if (on) {
    const room = await roomId(QUARANTINE_ROOM);
    if (room) await addRoomMember(room, target.id, { addedBy: byActorId ?? undefined });
  }
  await logEvent({
    actor_id: byActorId,
    kind: on ? 'actor.quarantined' : 'actor.quarantine_lifted',
    to_value: target.handle,
    payload: { ...(trimmed ? { reason: trimmed } : {}), ...(evidence ?? {}) },
  });
  return row ?? { quarantined_at: null, quarantine_reason: null };
}

/**
 * The activity trail for one sprint's issues, oldest first (#180).
 *
 * Joined to the actor so `actor_kind` is available, because the sprint pulse
 * splits human from agent and the events table holds only an id. Oldest first
 * matters: pointsByKind credits the LAST transition on a ticket, and that is
 * only the last one if the rows arrive in order.
 *
 * Capped, because a long sprint on a busy project is unbounded and this feeds a
 * page render. The cap is generous enough that hitting it means something
 * unusual, and the panel counts what it was given rather than claiming totals.
 */
export async function sprintActivity(sprintId: string, limit = 5000) {
  return q<{
    issue_key: string; kind: string;
    actor_handle: string | null; actor_kind: 'human' | 'agent' | null;
    created_at: string;
  }>(
    `select i.key as issue_key, e.kind, a.handle as actor_handle,
            a.kind as actor_kind, e.created_at
       from squareup.events e
       join squareup.issues i on i.id = e.issue_id
       left join squareup.actors a on a.id = e.actor_id
      where i.sprint_id = $1
      order by e.created_at asc
      limit $2`,
    [sprintId, limit],
  );
}
