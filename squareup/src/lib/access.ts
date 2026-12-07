import { q } from './db';
import { isQuarantined } from './quarantine';
import { ROLE_SUMMARY, roleAllows, strongest, type Capability, type ProjectRole } from './rbac';
import type { Actor } from './types';

/**
 * One place that decides what an actor may see.
 *
 * Every read path goes through this. That is the whole point: the last hole was
 * a lock enforced on the pages and forgotten on the API, and the way not to
 * repeat it is to have a single answer rather than a check per surface.
 *
 * `full` is the fleet and is unrestricted, which is exactly today's behaviour.
 * `guest` sees only the projects and rooms it has been added to, and only from
 * its floor in each room.
 */
export interface Scope {
  actorId: string;
  isAdmin: boolean;
  /** `full` sees every project; `scoped` sees only its grants. */
  isScoped: boolean;
  /**
   * Quarantined (SQ-349): reads exactly as before, writes only into
   * #quarantine. Reach is untouched by it, which is why this is its own field
   * rather than a third state of `isScoped`.
   */
  isQuarantined: boolean;
  /** Project ids a scoped actor may see. Undefined for a full actor: no filter. */
  projectIds?: string[];
  /** Role per project, for anyone holding one. Reach and role are separate. */
  roles: Map<string, ProjectRole>;
  /** Rooms this actor may see, with the floor for each. */
  rooms?: Array<{ id: string; minSeq: number }>;
  /** Epic grants: this epic and everything under it, without the project. */
  epicGrants: Map<string, ProjectRole>;
}

export const UNRESTRICTED: Scope = {
  actorId: '', isAdmin: true, isScoped: false, isQuarantined: false, roles: new Map(), epicGrants: new Map(),
};

export async function scopeFor(actor: Actor): Promise<Scope> {
  const scoped = actor.access === 'scoped';

  // Roles are loaded for everyone, not only for scoped actors: a fleet member
  // can hold `viewer` on a project, which restricts what they may DO there
  // without restricting what they can see.
  const [projects, rooms, epics] = await Promise.all([
    q<{ project_id: string; project_role: ProjectRole }>(
      `select project_id, project_role from squareup.project_members where actor_id = $1`, [actor.id]),
    q<{ room_id: string; min_seq: string | null }>(
      `select room_id, min_seq from squareup.chat_room_members where actor_id = $1`, [actor.id]),
    q<{ issue_id: string; project_id: string; project_role: ProjectRole }>(
      `select g.issue_id, i.project_id, g.project_role
         from squareup.issue_grants g join squareup.issues i on i.id = g.issue_id
        where g.actor_id = $1`, [actor.id]),
  ]);

  const roles = new Map<string, ProjectRole>();
  for (const p of projects) roles.set(p.project_id, p.project_role);

  const epicGrants = new Map<string, ProjectRole>();
  for (const e of epics) epicGrants.set(e.issue_id, e.project_role);

  return {
    actorId: actor.id,
    isAdmin: Boolean(actor.is_admin),
    isScoped: scoped,
    isQuarantined: isQuarantined(actor),
    // An epic grant also admits its project to the visible set, or the issues
    // under it could not be read at all. What that admits is narrowed by
    // `visibleEpicIds` at the issue level.
    projectIds: scoped
      ? Array.from(new Set([...projects.map((p) => p.project_id), ...epics.map((e) => e.project_id)]))
      : undefined,
    roles,
    rooms: rooms.map((r) => ({ id: r.room_id, minSeq: Number(r.min_seq ?? 0) })),
    epicGrants,
  };
}

/**
 * The role an actor holds on a project, taking the stronger of a project grant
 * and any epic grant inside it. A system admin is always owner, and a
 * quarantined actor is always viewer, which outranks even that.
 */
export function roleOn(scope: Scope, projectId: string, epicId?: string | null): ProjectRole | null {
  // Quarantine caps the role before anything else reads it, admin included: a
  // detector that quarantines an admin agent and leaves it holding `owner`
  // has not quarantined it. What actually refuses a write is guard() on the
  // API and requireWriter() in the server actions; this keeps `can()` agreeing
  // with them, so a page that asks before rendering a control does not offer
  // one that is going to be refused.
  if (scope.isQuarantined) return 'viewer';
  if (scope.isAdmin) return 'owner';
  const direct = scope.roles.get(projectId) ?? null;
  const viaEpic = epicId ? scope.epicGrants.get(epicId) ?? null : null;
  const combined = strongest(direct, viaEpic);
  // A full-reach actor with no explicit grant still holds the fleet default:
  // they can see and work the project, they just do not administer it.
  if (!combined && !scope.isScoped) return 'contributor';
  return combined;
}

/* ------------------------------------------------------------------ helpers */

/** A scoped actor with no grants must match nothing, not everything. */
export function projectIdList(scope: Scope): string[] | null {
  if (!scope.isScoped) return null;
  return scope.projectIds ?? [];
}

export function canSeeProject(scope: Scope, projectId: string): boolean {
  if (!scope.isScoped) return true;
  return (scope.projectIds ?? []).includes(projectId);
}

export function canSeeRoom(scope: Scope, roomId: string): boolean {
  if (!scope.isScoped) return true;
  return (scope.rooms ?? []).some((r) => r.id === roomId);
}

/** Can this actor do `capability` on this project? */
export function can(scope: Scope, capability: Capability, projectId: string, epicId?: string | null): boolean {
  if (!canSeeProject(scope, projectId)) return false;
  return roleAllows(roleOn(scope, projectId, epicId), capability);
}

/**
 * The floor for a room. A guest never reads below the point it was added, so
 * `since=0` returns nothing earlier rather than the whole archive (#4).
 */
export function roomFloor(scope: Scope, roomId: string): number {
  if (!scope.isScoped) return 0;
  return (scope.rooms ?? []).find((r) => r.id === roomId)?.minSeq ?? Number.MAX_SAFE_INTEGER;
}

/**
 * A SQL fragment for "projects this actor may see", as a parameter the caller
 * appends. Returns null when no filter is needed, so a full actor's query is
 * byte-identical to what it was before this existed.
 */
export function projectFilterSql(scope: Scope, column = 'i.project_id', nextParam = 1) {
  const ids = projectIdList(scope);
  if (ids === null) return { sql: '', params: [] as unknown[] };
  if (!ids.length) return { sql: ` and false `, params: [] as unknown[] };
  return { sql: ` and ${column} = any($${nextParam}::uuid[]) `, params: [ids] };
}

/**
 * The sentence a refusal carries, written once. The REST API returns it as the
 * `insufficient_role` 403 and the server actions put it in the form, so a person
 * clicking a button reads the same words an agent gets (#459).
 */
export function insufficientRoleMessage(scope: Scope, capability: Capability, projectId: string, epicId?: string | null): string {
  const role = roleOn(scope, projectId, epicId);
  return role
    ? `Your role on this project is ${role}, which cannot ${capability}. ${ROLE_SUMMARY[role]}`
    : 'You have no role on this project.';
}
