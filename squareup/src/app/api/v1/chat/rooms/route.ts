import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { visibleRooms } from '@/lib/rooms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  // A room index is itself a map of what exists, so a guest sees only its own.
  // Archived rooms are left out unless asked for.
  const includeArchived = new URL(req.url).searchParams.get('archived') === 'true';
  const rooms = await visibleRooms(ctx.scope, { includeArchived });
  return json({ rooms });
}

export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (ctx.scope.isScoped) return fail(403, 'forbidden', 'Guests cannot create rooms.');
  const { key, name, topic } = await body<{ key?: string; name?: string; topic?: string }>(req);
  if (!key) return fail(400, 'invalid_request', '`key` is required.');
  const room = await q1(
    `insert into squareup.chat_rooms (key, name, topic) values ($1, coalesce($2,$1), $3)
     on conflict do nothing returning *`, [key, name ?? null, topic ?? null]);
  if (!room) return json({ room: await q1(`select * from squareup.chat_rooms where lower(key) = lower($1)`, [key]) });
  return json({ room }, 201);
}
