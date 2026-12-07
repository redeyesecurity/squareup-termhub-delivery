/**
 * Integration identities (#450).
 *
 * Some actors are not agents anyone registered: they are the names an
 * integration acts under. Migrations 027 and 039 create `caver` (the detection
 * source) and `github` (the forge), and a Forgejo receiver acts as `forgejo`.
 * They hold events and comments, but they are not workers: they never claim,
 * never sign in and are not on a human's fleet, so People and agents lists them
 * apart and the Team page leaves them out of the agent counts.
 *
 * Matched by handle because that is how every receiver looks them up. The rows
 * stay as they are; this only decides how they are presented.
 */
export const INTEGRATION_HANDLES: readonly string[] = ['caver', 'github', 'forgejo'];

export function isIntegrationActor(handle: string | null | undefined): boolean {
  return INTEGRATION_HANDLES.includes((handle ?? '').trim().toLowerCase());
}

/**
 * Why `handle` cannot be given a ticket, or null when it can (#460). An
 * integration identity never claims or works, so assigning it parks the ticket
 * with nobody. `current` is the ticket's present assignee: a form that posts
 * the unchanged value back (an old ticket already on `caver`) is not an
 * assignment, so it is allowed.
 */
export function assigneeRefusal(handle: string | null | undefined, current: string | null | undefined): string | null {
  if (!isIntegrationActor(handle)) return null;
  if ((current ?? '').trim().toLowerCase() === (handle ?? '').trim().toLowerCase()) return null;
  return `"${(handle ?? '').trim()}" is an integration identity, not a worker. Assign a person or an agent.`;
}

/** The assignee choices for a form: integration actors left out, except the one the ticket already has so a save does not silently clear it. */
export function assigneeChoices<T extends { handle: string }>(actors: readonly T[], current: string | null | undefined): T[] {
  const cur = (current ?? '').trim().toLowerCase();
  return actors.filter((a) => !isIntegrationActor(a.handle) || a.handle.toLowerCase() === cur);
}
