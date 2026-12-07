import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const { handle, role } = await body<{ handle?: string; role?: string }>(req);
  if (!handle) return fail(400, 'invalid_request', '`handle` is required.');
  const [team, actor] = await Promise.all([
    q1<{ id: string }>(`select id from squareup.teams where lower(key) = lower($1)`, [key]),
    q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]),
  ]);
  if (!team) return fail(404, 'team_not_found', `No team ${key}`);
  if (!actor) return fail(404, 'actor_not_found', `No actor ${handle}`);
  await q(
    `insert into squareup.team_members (team_id, actor_id, role) values ($1,$2,coalesce($3,'member'))
     on conflict (team_id, actor_id) do update set role = excluded.role`,
    [team.id, actor.id, role ?? null]);
  return json({ ok: true });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const handle = new URL(req.url).searchParams.get('handle');
  if (!handle) return fail(400, 'invalid_request', '`handle` query parameter is required.');
  await q(
    `delete from squareup.team_members tm
      using squareup.teams t, squareup.actors a
      where tm.team_id = t.id and tm.actor_id = a.id
        and lower(t.key) = lower($1) and lower(a.handle) = lower($2)`, [key, handle]);
  return json({ ok: true });
}
