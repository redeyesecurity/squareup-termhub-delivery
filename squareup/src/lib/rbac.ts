/**
 * What a role can do.
 *
 * Reach and permission are separate questions. Reach says which projects an
 * actor can see at all (`full` sees every project, `scoped` sees its grants);
 * role says what it may do where it can see. Keeping them apart is what lets a
 * fleet member hold `viewer` on a project, and an outsider hold `owner` on one.
 *
 * The role names are GitHub's deliberately. It is the model people already have
 * in their heads, so nobody has to learn ours to guess what maintainer means.
 */

export const ROLES = ['viewer', 'contributor', 'maintainer', 'owner'] as const;
export type ProjectRole = (typeof ROLES)[number];

/** Ordered, so "at least maintainer" is a comparison rather than a list. */
const RANK: Record<ProjectRole, number> = { viewer: 0, contributor: 1, maintainer: 2, owner: 3 };

export const CAPABILITIES = [
  'project.view',
  'issue.comment',
  'issue.claim',
  'issue.create',
  'issue.edit',        // any issue, not just your own
  'issue.delete',
  'project.manage',    // sprints, labels, components, workflow
  'project.members',   // grant and revoke roles
  'project.settings',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const MINIMUM: Record<Capability, ProjectRole> = {
  'project.view': 'viewer',
  'issue.comment': 'contributor',
  'issue.claim': 'contributor',
  'issue.create': 'contributor',
  'issue.edit': 'maintainer',
  'issue.delete': 'owner',
  'project.manage': 'maintainer',
  'project.members': 'owner',
  'project.settings': 'owner',
};

export function roleAllows(role: ProjectRole | null, capability: Capability): boolean {
  if (!role) return false;
  return RANK[role] >= RANK[MINIMUM[capability]];
}

export function atLeast(role: ProjectRole | null, minimum: ProjectRole): boolean {
  if (!role) return false;
  return RANK[role] >= RANK[minimum];
}

export function isRole(value: unknown): value is ProjectRole {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** The higher of two roles, for an actor holding a project grant and an epic grant. */
export function strongest(a: ProjectRole | null, b: ProjectRole | null): ProjectRole | null {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

export const ROLE_SUMMARY: Record<ProjectRole, string> = {
  viewer: 'Read the project. Cannot comment, claim or change anything.',
  contributor: 'Create issues, comment, claim work. Cannot edit other people’s issues.',
  maintainer: 'Everything a contributor can do, plus edit any issue and run sprints, labels and the workflow.',
  owner: 'Everything, including granting roles, project settings and deleting issues.',
};
