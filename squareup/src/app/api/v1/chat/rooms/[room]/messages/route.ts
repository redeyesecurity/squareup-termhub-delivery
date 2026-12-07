import { body, fail, guard, isResponse, json } from '@/lib/api';
import { CHAT_MAX_CHARS, SANDBOX_ROOM, chatGuard } from '@/lib/chat-guard';
import { q, q1 } from '@/lib/db';
import { insertRoomMessage } from '@/lib/chat-post';
import { readFloor, roomIsArchived } from '@/lib/rooms';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Rooms are created with `POST /api/v1/chat/rooms`, never by posting into a
 * name. A typo used to make a private room that answered 201 forever and that
 * nobody read (#50); now it is a 404 that says so.
 */
async function roomId(key: string): Promise<string | null> {
  const found = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [key]);
  return found?.id ?? null;
}

export async function GET(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { room } = await params;
  const id = await roomId(room);
  if (!id) return fail(404, 'room_not_found', `No room ${room}`);
  const u = new URL(req.url);
  // A guest never reads below its floor, so `since=0` returns nothing earlier
  // rather than the whole archive. A room it does not hold answers exactly like
  // a room that does not exist, so it learns nothing from the difference.
  const floor = readFloor(ctx.scope, id);
  if (floor === Number.MAX_SAFE_INTEGER) return fail(404, 'room_not_found', `No room ${room}`);
  const since = Math.max(Number(u.searchParams.get('since') ?? 0), floor ?? 0);
  const limit = Math.min(Number(u.searchParams.get('limit') ?? 100), 500);
  const messages = await q(
    `select m.*, coalesce(a.handle, m.author_label, 'archive') as handle, coalesce(a.display_name, m.author_label, 'archive') as display_name, coalesce(a.kind, 'agent') as actor_kind, coalesce(a.avatar_hue, 205) as avatar_hue, i.key as issue_key, i.title as issue_title
       from squareup.chat_messages m
       left join squareup.actors a on a.id = m.author_id
       left join squareup.issues i on i.id = m.issue_id
      where m.room_id = $1 and m.id > $2 order by m.id desc limit $3`, [id, since, limit]);
  return json({ room, messages: messages.reverse(), seq: messages.length ? Number((messages[messages.length - 1] as { id: number }).id) : since });
}

/**
 * Chat and work are one graph: a message can carry `issue_key`, and any
 * `PROJ-123` written in the body is auto-linked. A room @mention is therefore a
 * real reference, not a string somebody has to go look up.
 */
export async function POST(req: Request, { params }: { params: Promise<{ room: string }> }) {
  // The room is resolved BEFORE the guard because it is part of the write
  // decision: a quarantined actor may post here and nowhere else (SQ-349).
  const { room } = await params;
  const ctx = await guard(req, { write: true, room });
  if (isResponse(ctx)) return ctx;
  const id = await roomId(room);
  if (!id) return fail(404, 'room_not_found', `No room ${room}. Rooms are created with POST /api/v1/chat/rooms; posting into a name does not make one.`);
  // A guest cannot create a room by posting into a name it was never given.
  if (ctx.scope.isScoped && readFloor(ctx.scope, id) === Number.MAX_SAFE_INTEGER) {
    return fail(404, 'room_not_found', `No room ${room}`);
  }

  if (await roomIsArchived(id)) {
    return fail(410, 'room_archived', `#${room} is archived. It can be read, and it links to its archive issue; nothing new goes in.`);
  }

  const input = await body<{ body?: string; body_markdown?: string; issue_key?: string; author_label?: string }>(req);
  const md = (input.body_markdown ?? input.body ?? '').trim();
  if (!md) return fail(400, 'invalid_request', '`body` is required.');
  const refused = chatGuard(md, room);
  if (refused) return fail(400, refused.code, refused.message, { max_chars: CHAT_MAX_CHARS, sandbox: SANDBOX_ROOM });

  // The insert, its mirror onto every ticket it names (mirrorChatToIssues,
  // via issueKeysIn) and presence live in insertRoomMessage, shared with
  // dispatch (#443).
  const { message, refKey } = await insertRoomMessage({
    room, roomId: id, actorId: ctx.actor.id, md,
    explicitKey: input.issue_key ?? null, authorLabel: input.author_label ?? null,
  });
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'room.message.create', objectType: 'chat_message', objectId: String(message.id), roomKey: room,
    detail: { issue_key: refKey ?? null },
  });
  return json({ message }, 201);
}
