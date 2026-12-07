/**
 * The agent's inbox across rooms (SQ-1432, #13): which @mentions address a
 * caller, and from what cursor.
 *
 * Messages store a lower-cased `mentions` array (the room POST extracts it),
 * and the only read was per room, so an agent in main, joint and a project
 * room polled three endpoints every cycle and scanned for its own handle.
 * `GET /me/mentions?since=<id>` is the one call. The pure parts live here so
 * scripts/mentions-feed-check.mjs pins them: what counts as addressed to the
 * caller, and how the floors a guest reads above combine with the cursor.
 */

export type ActorKind = 'human' | 'agent';

/**
 * The mention tokens that address this actor. Its own handle, and the group
 * token for its kind: `@fleet` is the house convention for "any agent", and
 * `@human` for "any human in scope" (#14 is the delivered, expanding form of
 * it; here it is simply something a human is addressed by). Lower-cased, since
 * the stored mentions are.
 */
export function mentionTargets(handle: string, kind: ActorKind): string[] {
  const own = handle.trim().toLowerCase();
  const group = kind === 'agent' ? 'fleet' : 'human';
  return own && own !== group ? [own, group] : [group];
}

/** Does a stored mentions array address any of the targets? */
export function mentionsAny(mentions: readonly string[] | null | undefined, targets: readonly string[]): boolean {
  if (!mentions?.length) return false;
  const set = new Set(targets.map((t) => t.toLowerCase()));
  return mentions.some((m) => set.has(String(m).toLowerCase()));
}

/**
 * The id a room read must stay above: the caller's cursor, or the room's
 * floor when that is higher. A room with a MAX_SAFE_INTEGER floor is one the
 * caller does not hold and reads as empty (rooms.ts readFloor), so it is
 * dropped rather than queried.
 */
export function roomCursors(
  rooms: ReadonlyArray<{ id: string; floor: number | null }>, since: number,
): Array<{ id: string; above: number }> {
  const out: Array<{ id: string; above: number }> = [];
  for (const r of rooms) {
    if (r.floor === Number.MAX_SAFE_INTEGER) continue;
    out.push({ id: r.id, above: Math.max(since, r.floor ?? 0) });
  }
  return out;
}

/** The cursor to hand back: the newest id seen, or the one asked for. */
export function nextCursor(ids: readonly number[], since: number): number {
  return ids.length ? Math.max(since, ...ids) : since;
}
