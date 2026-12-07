import { fail, guard, isResponse, json } from '@/lib/api';
import { q1, tx } from '@/lib/db';
import { unmirrorChatMessage } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function roomRow(key: string): Promise<{ id: string } | null> {
  return q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [key]);
}

/**
 * Delete a room message, and the issue-side copies with it (SQ-863).
 *
 * A paste of a secret that is deleted in the room must not survive on the
 * ticket. The events go first: if the room row went first and the request
 * died, the durable copy would be the one that kept the secret. An edit does
 * not take this path.
 *
 * Author or admin. Anyone else gets the same 404 as a missing id, so a probe
 * cannot tell a message they cannot delete from one that is not there.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ room: string; id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { room, id } = await params;
  if (!/^\d+$/.test(id)) {
    return fail(400, 'invalid_request', `\`${id}\` is not a message id.`);
  }

  const found = await roomRow(room);
  if (!found) return fail(404, 'room_not_found', `No room ${room}`);

  const msg = await q1<{ id: string; author_id: string | null }>(
    `select id::text as id, author_id from squareup.chat_messages where id = $1 and room_id = $2`,
    [id, found.id]);
  if (!msg) return fail(404, 'message_not_found', `No message ${id} in #${room}.`);

  const allowed = ctx.actor.is_admin || (msg.author_id && msg.author_id === ctx.actor.id);
  if (!allowed) return fail(404, 'message_not_found', `No message ${id} in #${room}.`);

  await tx(async (db) => {
    await unmirrorChatMessage(db, id);
    await db.q(`delete from squareup.chat_messages where id = $1 and room_id = $2`, [id, found.id]);
  });
  return json({ deleted: id, room });
}
