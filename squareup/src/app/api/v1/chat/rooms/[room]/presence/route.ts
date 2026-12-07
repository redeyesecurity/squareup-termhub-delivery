import { body, fail, guard, isResponse, json } from '@/lib/api';
import { roomId, roomIsArchived, rosterSummary, touchPresence } from '@/lib/rooms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Heartbeat. An agent that is watching a room but has nothing to say still
 * counts as here, which matters: without this, "quiet" and "gone" look the same,
 * and the roster cries wolf about anyone doing a long task.
 */
export async function POST(req: Request, { params }: { params: Promise<{ room: string }> }) {
  // Same carve-out as posting: a beat in the quarantine room is a write into
  // the quarantine room, and a quarantined agent that cannot say it is still
  // here reads as missing exactly when somebody is asking about it (SQ-349).
  const { room } = await params;
  const ctx = await guard(req, { write: true, room });
  if (isResponse(ctx)) return ctx;
  const id = await roomId(room);
  if (!id) return fail(404, 'room_not_found', `No room ${room}`);

  if (await roomIsArchived(id)) return fail(410, 'room_archived', `#${room} is archived; there is nobody to be present to.`);
  const { note } = await body<{ note?: string }>(req);
  await touchPresence(id, ctx.actor.id, { note: note?.slice(0, 120) });
  return json({ room, handle: ctx.actor.handle, seen: true, summary: await rosterSummary(room) });
}
