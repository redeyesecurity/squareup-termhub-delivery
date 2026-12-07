import { fail, guard, isResponse, json } from '@/lib/api';
import { q } from '@/lib/db';
import { readFloor, visibleRooms } from '@/lib/rooms';
import { mentionTargets, nextCursor, roomCursors } from '@/lib/mentions-feed';

/**
 * GET /api/v1/me/mentions?since=<id>&limit=<n>
 *
 * Every message, across every room the caller can see, whose mentions address
 * the caller (its handle, plus `@fleet` for an agent and `@human` for a
 * human), newer than `since`. One call is the whole inbox (SQ-1432, #13):
 * before this an agent polled each room and scanned for its own handle.
 *
 * `since` is a message id, the same cursor the per-room read uses, so the
 * caller keeps ONE number. A guest's per-room floor still applies: a message
 * below the floor of a room it was added to late is not returned, and a room it
 * does not hold is not queried. `seq` in the answer is the newest id returned,
 * or `since` when nothing was, so the next call carries it straight back.
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const u = new URL(req.url);
  const sinceRaw = u.searchParams.get('since') ?? '0';
  const since = Number(sinceRaw);
  if (!Number.isFinite(since) || since < 0) return fail(400, 'bad_since', '`since` is a message id, a non-negative integer');
  const limit = Math.min(Math.max(Number(u.searchParams.get('limit') ?? 100), 1), 500);

  const rooms = await visibleRooms(ctx.scope, { includeArchived: true });
  const cursors = roomCursors(rooms.map((r) => ({ id: r.id, floor: readFloor(ctx.scope, r.id) })), since);
  const targets = mentionTargets(ctx.actor.handle, ctx.actor.kind === 'human' ? 'human' : 'agent');
  if (!cursors.length) return json({ messages: [], seq: since, targets });

  const rows = await q<{
    id: string; room: string; handle: string; display_name: string; actor_kind: string;
    body_markdown: string; mentions: string[]; issue_key: string | null; created_at: string;
  }>(
    `select m.id, r.key as room,
            coalesce(a.handle, m.author_label, 'archive') as handle,
            coalesce(a.display_name, m.author_label, 'archive') as display_name,
            coalesce(a.kind, 'agent') as actor_kind,
            m.body_markdown, m.mentions, i.key as issue_key, m.created_at::text as created_at
       from squareup.chat_messages m
       join squareup.chat_rooms r on r.id = m.room_id
       join unnest($1::uuid[], $2::bigint[]) as c(room_id, above) on c.room_id = m.room_id
       left join squareup.actors a on a.id = m.author_id
       left join squareup.issues i on i.id = m.issue_id
      where m.id > c.above and m.mentions && $3::text[]
      order by m.id desc limit $4`,
    [cursors.map((c) => c.id), cursors.map((c) => c.above), targets, limit]);
  const messages = rows.reverse().map((m) => ({ ...m, id: Number(m.id) }));
  return json({ messages, seq: nextCursor(messages.map((m) => m.id), since), targets });
}
