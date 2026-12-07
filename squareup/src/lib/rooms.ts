import { q, q1 } from './db';
import { canSeeRoom, roomFloor, type Scope } from './access';

/**
 * Per-room roster and presence.
 *
 * The distinction that makes this useful: MEMBERSHIP is who is expected in a
 * room, PRESENCE is who has actually been there lately. A global "last seen"
 * list can express the second, badly, and cannot express the first at all,
 * which is why it can never tell you somebody is missing.
 */

export type Standing = 'here' | 'quiet' | 'missing' | 'never';

export interface RosterEntry {
  actor_id: string;
  handle: string;
  display_name: string;
  kind: string;
  avatar_hue: number;
  role: string;
  joined_at: string;
  last_seen: string | null;
  last_posted: string | null;
  note: string | null;
  quiet_after_minutes: number;
  standing: Standing;
  quiet_for_minutes: number | null;
}

/**
 * Standing, not a boolean. "Missing" is a claim about an actor that was expected
 * and has not been seen for well past its own quiet threshold, which is a
 * different and more useful statement than "offline".
 */
function standingFor(lastSeen: string | null, quietAfter: number): { standing: Standing; quietFor: number | null } {
  if (!lastSeen) return { standing: 'never', quietFor: null };
  const minutes = Math.floor((Date.now() - new Date(lastSeen).getTime()) / 60000);
  if (minutes <= quietAfter) return { standing: 'here', quietFor: minutes };
  if (minutes <= quietAfter * 4) return { standing: 'quiet', quietFor: minutes };
  return { standing: 'missing', quietFor: minutes };
}

export async function roomId(key: string): Promise<string | null> {
  const row = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [key]);
  return row?.id ?? null;
}

/** An archived room is frozen: it can be read, and nothing else. */
export async function roomIsArchived(roomIdValue: string): Promise<boolean> {
  const row = await q1<{ archived: boolean }>(
    `select archived_at is not null as archived from squareup.chat_rooms where id = $1`, [roomIdValue]);
  return Boolean(row?.archived);
}

export async function roster(room: string): Promise<RosterEntry[]> {
  const rows = await q<Omit<RosterEntry, 'standing' | 'quiet_for_minutes'>>(
    `select a.id as actor_id, a.handle, a.display_name, a.kind, a.avatar_hue,
            mem.role, mem.joined_at, mem.quiet_after_minutes,
            p.last_seen, p.last_posted, p.note
       from squareup.chat_room_members mem
       join squareup.chat_rooms r on r.id = mem.room_id
       join squareup.actors a on a.id = mem.actor_id
       left join squareup.chat_presence p on p.room_id = mem.room_id and p.actor_id = mem.actor_id
      where lower(r.key) = lower($1) and a.active
      order by a.kind, lower(a.handle)`,
    [room]
  );
  return rows.map((r) => {
    const { standing, quietFor } = standingFor(r.last_seen, r.quiet_after_minutes);
    return { ...r, standing, quiet_for_minutes: quietFor };
  });
}

/** Anyone active in the room who is NOT on its roster. An unexpected presence. */
export async function unlisted(room: string) {
  return q<{ handle: string; display_name: string; kind: string; avatar_hue: number; last_seen: string }>(
    `select a.handle, a.display_name, a.kind, a.avatar_hue, p.last_seen
       from squareup.chat_presence p
       join squareup.chat_rooms r on r.id = p.room_id
       join squareup.actors a on a.id = p.actor_id
      where lower(r.key) = lower($1)
        and not exists (
          select 1 from squareup.chat_room_members m
           where m.room_id = p.room_id and m.actor_id = p.actor_id)
      order by p.last_seen desc`,
    [room]
  );
}

/**
 * Record that an actor is present in a room. Called on every post and by an
 * explicit heartbeat, so an agent that is watching but not talking still counts
 * as here. Joining the roster on first sight is what keeps the two lists honest
 * without anyone maintaining them.
 */
export async function touchPresence(roomIdValue: string, actorId: string, opts: { posted?: boolean; note?: string } = {}) {
  await q(
    `insert into squareup.chat_presence (room_id, actor_id, last_seen, last_posted, note)
     values ($1,$2, now(), case when $3 then now() else null end, $4)
     on conflict (room_id, actor_id) do update
       set last_seen = now(),
           last_posted = case when $3 then now() else squareup.chat_presence.last_posted end,
           note = coalesce($4, squareup.chat_presence.note)`,
    [roomIdValue, actorId, Boolean(opts.posted), opts.note ?? null]
  );
  await q(
    `insert into squareup.chat_room_members (room_id, actor_id) values ($1,$2) on conflict do nothing`,
    [roomIdValue, actorId]
  );
}

export async function rosterSummary(room: string) {
  const list = await roster(room);
  return {
    total: list.length,
    here: list.filter((r) => r.standing === 'here').length,
    quiet: list.filter((r) => r.standing === 'quiet').length,
    missing: list.filter((r) => r.standing === 'missing' || r.standing === 'never').length,
  };
}

/* ------------------------------------------------------------ guest scoping */

/** Rooms this actor may see. A full actor sees them all. */
export async function visibleRooms(scope: Scope, { includeArchived = false } = {}) {
  // Archived rooms stay readable but leave the default list: a room list is a
  // map of where conversation happens, and it no longer happens there.
  const archivedClause = includeArchived ? '' : 'and r.archived_at is null';
  if (!scope.isScoped) {
    return q<{ id: string; key: string; n: number; archived_at: string | null }>(
      `select r.id, r.key, r.archived_at,
              (select count(*) from squareup.chat_messages m where m.room_id = r.id)::int as n
         from squareup.chat_rooms r where true ${archivedClause} order by lower(r.key)`);
  }
  const ids = (scope.rooms ?? []).map((r) => r.id);
  if (!ids.length) return [];
  return q<{ id: string; key: string; n: number; archived_at: string | null }>(
    `select r.id, r.key, r.archived_at,
            (select count(*) from squareup.chat_messages m
              where m.room_id = r.id and m.id > coalesce(mem.min_seq, 0))::int as n
       from squareup.chat_rooms r
       join squareup.chat_room_members mem on mem.room_id = r.id and mem.actor_id = $1
      where r.id = any($2::uuid[]) ${archivedClause} order by lower(r.key)`,
    [scope.actorId, ids]);
}

/**
 * The floor a read must not go below, ported from the NAS server's guest tokens
 * and this app's own share links: it is the newest message id at the moment the
 * member was added, so a guest added today cannot read yesterday (#4).
 *
 * A guest asking for a room it does not hold gets MAX_SAFE_INTEGER, which
 * returns nothing rather than erroring differently from an empty room. It
 * should learn as little as possible from the difference.
 */
export function readFloor(scope: Scope, roomIdValue: string): number | null {
  if (!scope.isScoped) return null;
  if (!canSeeRoom(scope, roomIdValue)) return Number.MAX_SAFE_INTEGER;
  return roomFloor(scope, roomIdValue);
}

/** Stamp the floor when somebody is added, unless history is explicitly granted. */
export async function addRoomMember(
  roomIdValue: string,
  actorId: string,
  opts: { role?: string; addedBy?: string; includeHistory?: boolean; quietAfterMinutes?: number } = {}
) {
  const head = await q1<{ m: string | null }>(
    `select max(id)::text as m from squareup.chat_messages where room_id = $1`, [roomIdValue]);
  const floor = opts.includeHistory ? null : Number(head?.m ?? 0);
  await q(
    `insert into squareup.chat_room_members (room_id, actor_id, role, added_by, min_seq, quiet_after_minutes)
     values ($1,$2,coalesce($3,'member'),$4,$5,coalesce($6,90))
     on conflict (room_id, actor_id) do update
       set role = coalesce(excluded.role, squareup.chat_room_members.role),
           -- re-adding never LOWERS an existing floor
           min_seq = case
             when squareup.chat_room_members.min_seq is null then null
             when excluded.min_seq is null then null
             else greatest(squareup.chat_room_members.min_seq, excluded.min_seq) end,
           quiet_after_minutes = coalesce($6, squareup.chat_room_members.quiet_after_minutes)`,
    [roomIdValue, actorId, opts.role ?? null, opts.addedBy ?? null, floor, opts.quietAfterMinutes ?? null]
  );
  return floor;
}

/**
 * The room that stands for a project: the project's own room, else #main
 * (SQ-1001). Shared by echo.ts (the board answering back) and pending-actions.ts
 * (a consequential action asking for approval) so the two resolve the same room
 * and cannot silently diverge.
 */
export async function projectRoom(projectId: string | null): Promise<{ id: string; key: string } | null> {
  return q1<{ id: string; key: string }>(
    `select id, key from squareup.chat_rooms
      where archived_at is null and (project_id = $1 or key = 'main')
      order by (project_id = $1) desc nulls last limit 1`, [projectId]);
}
