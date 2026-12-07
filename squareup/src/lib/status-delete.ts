/**
 * Removing a project status (#460).
 *
 * A project made before 0.104 kept statuses nobody uses ('Evidence Retention',
 * 'Waiting: Security') as empty board columns, and the API had only GET and
 * POST. Pure and import-free, like resolution-status.ts, so a plain node check
 * pins the decision without the database layer.
 *
 * Two things refuse a removal:
 *   - a ticket is in the status, closed and archived ones included
 *     (409 `status_in_use`, with the count), because every ticket must hold a
 *     status and moving them is somebody's decision, not ours;
 *   - it is the last status of its category (409 `last_in_category`), because
 *     the workflow reads three categories: `todo` is where a new ticket starts,
 *     `in_progress` is where a claim moves it, `done` is what closing, sprint
 *     completion, burndown and every roll-up count as shipped.
 */

export const REQUIRED_CATEGORIES = ['todo', 'in_progress', 'done'] as const;

export interface StatusRef {
  id: string;
  name: string;
  category: string;
  is_default?: boolean;
}

export interface StatusDeleteRefusal {
  http: 404 | 409;
  code: 'status_not_found' | 'status_in_use' | 'last_in_category';
  message: string;
  tickets?: number;
  category?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The status a path segment names: its id, or its name in any case. */
export function findStatus<T extends StatusRef>(statuses: readonly T[], ref: string): T | null {
  const r = (ref ?? '').trim();
  if (!r) return null;
  if (UUID.test(r)) return statuses.find((s) => s.id.toLowerCase() === r.toLowerCase()) ?? null;
  return statuses.find((s) => s.name.trim().toLowerCase() === r.toLowerCase()) ?? null;
}

/** Why this status cannot be removed, or null when it can. `statuses` is every status of the project. */
export function statusDeleteRefusal(
  statuses: readonly StatusRef[],
  ref: string,
  ticketCount: (statusId: string) => number,
): StatusDeleteRefusal | null {
  const status = findStatus(statuses, ref);
  if (!status) return { http: 404, code: 'status_not_found', message: `No status "${ref}" in this project.` };
  const n = ticketCount(status.id);
  if (n > 0) {
    return {
      http: 409, code: 'status_in_use', tickets: n,
      message: `${n} ticket${n === 1 ? ' is' : 's are'} in "${status.name}" (closed and archived ones count). Move ${n === 1 ? 'it' : 'them'} to another status first.`,
    };
  }
  const sameCategory = statuses.filter((s) => s.category === status.category).length;
  if ((REQUIRED_CATEGORIES as readonly string[]).includes(status.category) && sameCategory <= 1) {
    return {
      http: 409, code: 'last_in_category', category: status.category,
      message: `"${status.name}" is the only ${status.category.replace('_', ' ')} status. The workflow needs one in each of todo, in progress and done; add another first.`,
    };
  }
  return null;
}

/** Whether the Remove control is offered for a status holding `tickets` tickets. */
export function canOfferRemove(statuses: readonly StatusRef[], statusId: string, tickets: number): boolean {
  return statusDeleteRefusal(statuses, statusId, () => tickets) === null;
}
