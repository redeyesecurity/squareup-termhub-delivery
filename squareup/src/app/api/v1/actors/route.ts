import { body, fail, guard, isResponse, json } from '@/lib/api';
import { generatePassword, hashPassword } from '@/lib/auth';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const COLS = `id, kind, handle, display_name, email, title, avatar_hue, is_admin, active,
              must_change_password, created_at, last_seen_at`;

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const kind = new URL(req.url).searchParams.get('kind');
  // A guest sees only actors it shares a project or a room with. A full
  // directory of everyone is itself information about the shape of the team.
  if (ctx.scope.isScoped) {
    const actors = await q(
      // No DISTINCT: the predicate already yields one row per actor, and with
      // DISTINCT the `order by lower(handle)` is not in the select list, which
      // Postgres rejects outright. That made this route 500 rather than filter.
      `select ${COLS}, 0 as assigned_count, 0 as claim_count
         from squareup.actors a
        where a.active and (
          a.id = $1
          or exists (select 1 from squareup.project_members m
                      where m.actor_id = a.id and m.project_id = any($2::uuid[]))
          or exists (select 1 from squareup.chat_room_members r
                      where r.actor_id = a.id and r.room_id = any($3::uuid[])))
        order by kind, lower(handle)`,
      [ctx.actor.id, ctx.scope.projectIds ?? [], (ctx.scope.rooms ?? []).map((r) => r.id)]);
    return json({ actors });
  }
  const actors = await q(
    `select ${COLS},
            (select count(*) from squareup.issues i where i.assignee_id = a.id)::int as assigned_count,
            (select count(*) from squareup.issues i where i.claim_actor_id = a.id)::int as claim_count
       from squareup.actors a where a.active ${kind ? 'and kind = $1' : ''} order by kind, lower(handle)`,
    kind ? [kind] : []);
  return json({ actors });
}

/**
 * Registering an agent is the same call as registering a person. That is the
 * point: one actor table means teams, assignment and chat never branch on kind.
 */
export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const input = await body<{
    kind?: string; handle?: string; display_name?: string; email?: string;
    title?: string; avatar_hue?: number; password?: string; is_admin?: boolean;
  }>(req);
  if (!input.handle) return fail(400, 'invalid_request', '`handle` is required.');
  const kind = input.kind ?? 'agent';
  if (kind !== 'human' && kind !== 'agent') return fail(400, 'invalid_request', '`kind` must be human or agent.');
  if (kind === 'human' && !ctx.actor.is_admin) return fail(403, 'forbidden', 'Only an admin can create a human actor.');
  if (ctx.scope.isScoped) return fail(403, 'forbidden', 'Guests cannot register actors.');

  const dupe = await q(`select 1 from squareup.actors where lower(handle) = lower($1)`, [input.handle]);
  if (dupe.length) return fail(409, 'handle_taken', `Handle ${input.handle} is already registered.`);

  // A human with no password is an account nobody can sign in to, so one is
  // always minted and returned once. Agents never get one; they carry a key.
  const oneTime = kind === 'human' ? (input.password ?? generatePassword()) : null;

  const actor = await q1(
    `insert into squareup.actors
       (kind, handle, display_name, email, title, avatar_hue, password_hash, is_admin,
        must_change_password, password_set_at, created_by)
     values ($1,$2,$3,$4,$5,coalesce($6,205),$7,coalesce($8,false),$9,$10,$11) returning ${COLS}`,
    [kind, input.handle, input.display_name ?? input.handle, input.email ?? null, input.title ?? null,
     input.avatar_hue ?? null, oneTime ? hashPassword(oneTime) : null,
     input.is_admin && ctx.actor.is_admin ? true : false,
     oneTime !== null && !input.password, oneTime ? new Date().toISOString() : null, ctx.actor.id]);
  await logEvent({ actor_id: ctx.actor.id, kind: 'actor.created', to_value: input.handle, payload: { kind } });

  return json(
    oneTime && !input.password
      ? { actor, password: oneTime, warning: 'Shown once. The account must replace it at first sign-in.' }
      : { actor },
    201);
}
