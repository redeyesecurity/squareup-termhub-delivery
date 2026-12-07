/**
 * Issue move planner: pure functions, NO IMPORTS (#285, SQ-885, SQ-1298).
 *
 * Same discipline as src/lib/retention-plan.ts and src/lib/export-plan.ts: a
 * move's correctness rests on "may this caller do it", "which status does the
 * target project use" and "what does the record of it say" all answering
 * identically everywhere they are asked (the API route, the UI server action,
 * this check), with no database and no bundler in the way of pinning that.
 * src/lib/issue-move.ts is the impure other half: it fetches the issue, the
 * target project, its statuses and the caller's roles from Postgres, calls
 * `planIssueMove` to decide, and applies the decision in one transaction.
 *
 * WHAT THIS DECIDES.
 *
 * 1. Whether the move is allowed at all: a different project that actually
 *    exists, a caller who is a global admin or an owner on the source or the
 *    target project (issue #285: "admin or target/source project admin"),
 *    and an issue nobody else is holding (a claimant may move their own).
 * 2. The target status: same CATEGORY in the target project's workflow when
 *    one exists there, else the target's default status. Never the same
 *    status id, since it belongs to the wrong project's workflow.
 * 3. The new key, from the target project's next_number.
 * 4. What gets dropped. SQ-1298 is explicit that a move must not silently
 *    carry project-scoped fields into a project they do not belong to:
 *    sprint, epic and parent are always cleared, and the plan says so rather
 *    than leaving the caller to notice a stale reference later. `team` is
 *    NOT project-scoped (squareup.teams carries no project_id, 001_init.sql)
 *    so it is left alone unless the caller explicitly asks to change it.
 * 5. The record: the `issue.moved` event payload, the audit detail, the
 *    system comment body, and the room echo, all built once here so the API
 *    route and the UI action produce byte-identical records of the same move.
 */

export type MoveProjectRole = 'viewer' | 'contributor' | 'maintainer' | 'owner' | null;
export type MoveStatusCategory = 'todo' | 'in_progress' | 'done';

export interface MoveStatusInput {
  id: string;
  name: string;
  category: MoveStatusCategory;
  position: number;
  isDefault: boolean;
}

export interface MoveSourceInput {
  id: string;
  key: string;
  projectId: string;
  projectKey: string;
  statusCategory: MoveStatusCategory;
  statusName: string;
  epicKey: string | null;
  parentKey: string | null;
  sprintId: string | null;
  /** Who currently holds the claim, or null. Used only to decide 409/who's-mine. */
  claimActorId: string | null;
  claimHandle: string | null;
}

export interface MoveTargetInput {
  /** Null when no project matches the requested key: refused with `project_not_found`. */
  id: string | null;
  key: string;
  nextNumber: number;
  statuses: MoveStatusInput[];
}

export interface MoveCallerInput {
  actorId: string;
  isAdmin: boolean;
  sourceRole: MoveProjectRole;
  targetRole: MoveProjectRole;
}

export interface MoveTeamInput {
  /** Caller sent no `team` field: leave team_id untouched. */
  requested: false;
}
export interface MoveTeamChangeInput {
  requested: true;
  /** '' clears the team. Non-empty and `found: false` is refused with `team_not_found`. */
  key: string;
  found: boolean;
  id: string | null;
}

export interface PlanMoveInput {
  source: MoveSourceInput;
  target: MoveTargetInput;
  caller: MoveCallerInput;
  team: MoveTeamInput | MoveTeamChangeInput;
}

export type MoveRefusalCode =
  | 'same_project'
  | 'project_not_found'
  | 'insufficient_role'
  | 'claim_held'
  | 'team_not_found'
  | 'no_target_status';

export interface MoveRefusal {
  ok: false;
  status: number;
  code: MoveRefusalCode;
  message: string;
}

export interface MoveEcho {
  kind: 'transition';
  from: string;
  to: string;
}

export interface MovePlanResult {
  ok: true;
  fromKey: string;
  toKey: string;
  toNumber: number;
  fromProjectKey: string;
  toProjectKey: string;
  targetStatusId: string;
  targetStatusName: string;
  clearedFields: Array<'epic' | 'parent' | 'sprint'>;
  /** undefined = leave team_id as-is; null = clear; string = set to that id. */
  teamId: string | null | undefined;
  event: {
    kind: 'issue.moved';
    payload: { from_key: string; to_key: string; from_project: string; to_project: string };
  };
  auditDetail: Record<string, unknown>;
  commentBody: string;
  echo: MoveEcho;
}

export type MovePlan = MoveRefusal | MovePlanResult;

/** The target status for the moved issue: same category first, else the target's default, else its first status by position. */
export function pickTargetStatus(category: MoveStatusCategory, statuses: MoveStatusInput[]): MoveStatusInput | null {
  if (!statuses.length) return null;
  const sameCategory = statuses
    .filter((s) => s.category === category)
    .sort((a, b) => a.position - b.position);
  if (sameCategory.length) return sameCategory[0];
  const withDefault = [...statuses].sort((a, b) => (a.isDefault === b.isDefault ? a.position - b.position : a.isDefault ? -1 : 1));
  return withDefault[0];
}

/** Global admin, or owner on the source or the target project (issue #285). */
export function callerMayMove(caller: MoveCallerInput): boolean {
  return caller.isAdmin || caller.sourceRole === 'owner' || caller.targetRole === 'owner';
}

export function planIssueMove(input: PlanMoveInput): MovePlan {
  const { source, target, caller, team } = input;

  if (target.id === null) {
    return { ok: false, status: 404, code: 'project_not_found', message: `No project with key ${target.key}.` };
  }
  if (target.id === source.projectId) {
    return { ok: false, status: 400, code: 'same_project', message: `${source.key} is already in ${source.projectKey}. Nothing to move.` };
  }
  if (!callerMayMove(caller)) {
    return {
      ok: false, status: 403, code: 'insufficient_role',
      message: `Moving ${source.key} to ${target.key} needs admin, or owner on ${source.projectKey} or ${target.key}.`,
    };
  }
  if (source.claimActorId !== null && source.claimActorId !== caller.actorId) {
    return {
      ok: false, status: 409, code: 'claim_held',
      message: `${source.key} is claimed by ${source.claimHandle ?? 'another actor'}. Ask them to release it, or move it yourself once you hold it.`,
    };
  }

  const targetTeamId: string | null | undefined = team.requested
    ? (team.key === '' ? null : team.found ? team.id : undefined)
    : undefined;
  if (team.requested && team.key !== '' && !team.found) {
    return { ok: false, status: 400, code: 'team_not_found', message: `No team "${team.key}".` };
  }

  const status = pickTargetStatus(source.statusCategory, target.statuses);
  if (!status) {
    return { ok: false, status: 400, code: 'no_target_status', message: `${target.key} has no workflow to move into.` };
  }

  const toKey = `${target.key}-${target.nextNumber}`;
  const cleared: Array<'epic' | 'parent' | 'sprint'> = [];
  if (source.epicKey !== null) cleared.push('epic');
  if (source.parentKey !== null) cleared.push('parent');
  if (source.sprintId !== null) cleared.push('sprint');

  const clearedNote = cleared.length
    ? ` ${cleared.join(', ')} cleared: ${cleared.length === 1 ? 'it belonged' : 'they belonged'} to ${source.projectKey}, not ${target.key}.`
    : '';
  const statusNote = status.category === source.statusCategory && status.name !== source.statusName
    ? ` Status mapped ${source.statusName} -> ${status.name} (same category, ${target.key}'s workflow).`
    : status.category !== source.statusCategory
      ? ` Status reset to ${target.key}'s default (${status.name}): no ${source.statusCategory} status there.`
      : '';

  return {
    ok: true,
    fromKey: source.key,
    toKey,
    toNumber: target.nextNumber,
    fromProjectKey: source.projectKey,
    toProjectKey: target.key,
    targetStatusId: status.id,
    targetStatusName: status.name,
    clearedFields: cleared,
    teamId: targetTeamId,
    event: {
      kind: 'issue.moved',
      payload: { from_key: source.key, to_key: toKey, from_project: source.projectKey, to_project: target.key },
    },
    auditDetail: {
      from_key: source.key, to_key: toKey,
      from_project: source.projectKey, to_project: target.key,
      cleared_fields: cleared,
      team_changed: targetTeamId !== undefined,
      target_status: status.name,
    },
    commentBody: `Moved from ${source.key} to ${toKey} (${source.projectKey} -> ${target.key}).${statusNote}${clearedNote}`,
    echo: { kind: 'transition', from: source.key, to: toKey },
  };
}
