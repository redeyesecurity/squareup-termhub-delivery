import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { addRoomMember, roomId, roster, rosterSummary, unlisted } from '@/lib/rooms';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Who is in THIS room. Deliberately per-room, which is the thing a global
 * `/agents` list cannot express: an agent can be present in one room and absent
 * from another, and only a room-scoped roster makes an absence visible.
 */
export async function GET(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { room } = await params;
  if (!(await roomId(room))) return fail(404, 'room_not_found', `No room ${room}`);

  const [members, summary, strays] = await Promise.all([roster(room), rosterSummary(room), unlisted(room)]);
  return json({
    room,
    summary,
    members,
    // Present but not on the roster. Usually somebody who wandered in, sometimes
    // an agent nobody remembered to add.
    unlisted: strays,
    missing: members.filter((m) => m.standing === 'missing' || m.standing === 'never').map((m) => m.handle),
  });
}

export async function POST(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { room } = await params;
  const id = await roomId(room);
  if (!id) return fail(404, 'room_not_found', `No room ${room}`);

  const input = await body<{
    handle?: string; role?: string; quiet_after_minutes?: number; include_history?: boolean;
  }>(req);
  const handle = input.handle ?? ctx.actor.handle;
  const target = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target) return fail(404, 'actor_not_found', `No actor ${handle}`);

  // Adding somebody else, or granting history, is an admin act. Adding YOURSELF
  // to a room you can already see is not, which is how an agent joins.
  const addingSomeoneElse = target.id !== ctx.actor.id;
  if ((addingSomeoneElse || input.include_history) && !ctx.actor.is_admin) {
    return fail(403, 'forbidden', 'Adding another actor, or granting history, needs an admin actor.');
  }

  // The floor is stamped here: the room's newest message id right now, so a
  // guest added today cannot read the archive behind it.
  const floor = await addRoomMember(id, target.id, {
    role: input.role,
    addedBy: ctx.actor.id,
    includeHistory: Boolean(input.include_history),
    quietAfterMinutes: input.quiet_after_minutes,
  });
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'room.join', objectType: 'room_member', objectId: handle, roomKey: room,
    detail: { role: input.role ?? null, added_by: ctx.actor.handle, include_history: Boolean(input.include_history) },
  });
  return json({ room, handle, joined: true, min_seq: floor, reads_history: floor === null }, 201);
}

export async function DELETE(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { room } = await params;
  const handle = new URL(req.url).searchParams.get('handle') ?? ctx.actor.handle;
  await q(
    `delete from squareup.chat_room_members m
      using squareup.chat_rooms r, squareup.actors a
      where m.room_id = r.id and m.actor_id = a.id
        and lower(r.key) = lower($1) and lower(a.handle) = lower($2)`,
    [room, handle]
  );
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'room.leave', objectType: 'room_member', objectId: handle, roomKey: room,
  });
  return json({ room, handle, removed: true });
}
