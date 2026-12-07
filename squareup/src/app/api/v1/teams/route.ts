import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const teams = await q(
    `select t.*,
            (select coalesce(json_agg(json_build_object(
                'id', a.id, 'handle', a.handle, 'display_name', a.display_name,
                'kind', a.kind, 'role', tm.role, 'avatar_hue', a.avatar_hue) order by tm.role, a.handle), '[]'::json)
               from squareup.team_members tm join squareup.actors a on a.id = tm.actor_id
              where tm.team_id = t.id) as members,
            (select count(*) from squareup.issues i join squareup.statuses s on s.id = i.status_id
              where i.team_id = t.id and s.category <> 'done')::int as open_issues
       from squareup.teams t order by lower(t.name)`);
  return json({ teams });
}

export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const input = await body<{ key?: string; name?: string; description?: string; hue?: number; members?: string[] }>(req);
  if (!input.key || !input.name) return fail(400, 'invalid_request', '`key` and `name` are required.');
  const dupe = await q(`select 1 from squareup.teams where lower(key) = lower($1)`, [input.key]);
  if (dupe.length) return fail(409, 'team_exists', `Team key ${input.key} is taken.`);

  const team = await q1<{ id: string }>(
    `insert into squareup.teams (key, name, description, hue) values ($1,$2,$3,coalesce($4,205)) returning *`,
    [input.key, input.name, input.description ?? null, input.hue ?? null]);
  for (const handle of input.members ?? []) {
    const a = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
    if (a) await q(`insert into squareup.team_members (team_id, actor_id) values ($1,$2) on conflict do nothing`, [team!.id, a.id]);
  }
  return json({ team }, 201);
}
