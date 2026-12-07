import { asBoolean, body, enumRefusal, fail, guard, INVALID, invalidField, isResponse, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';
import { mintShareToken } from '@/lib/share';
import { shareMode, SHARE_MODES, shareWindow, type ShareMode } from '@/lib/share-window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const base = () => (process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');

export async function GET(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { room } = await params;
  const links = await q<{ token: string; max_seq: string | null }>(
    `select s.id, s.token, s.label, s.min_seq, s.max_seq, s.created_at, s.expires_at, s.revoked_at,
            s.view_count, s.last_viewed_at, a.handle as created_by
       from squareup.chat_share_links s
       join squareup.chat_rooms r on r.id = s.room_id
       left join squareup.actors a on a.id = s.created_by
      where lower(r.key) = lower($1)
      order by s.revoked_at nulls first, s.created_at desc`, [room]);
  return json({
    // `mode` is derived, not stored, so it is attached on the way out: a caller
    // reading the list should not have to know that a null ceiling means live.
    links: links.map((l) => ({ ...l, mode: shareMode(l), url: `${base()}/s/${l.token}` })),
  });
}

/**
 * Mint a public read-only link, live or frozen (SQ-122).
 *
 * `mode: "live"` (the default) keeps streaming as the room moves, and starts at
 * the room's newest message id right now, so whoever you send it to sees the
 * conversation from here on and not the archive behind it. `mode: "frozen"` is
 * a record instead: it ends at that same id, so nothing said afterwards can
 * leak into a link that has already been sent.
 */
export async function POST(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { room } = await params;
  const input = await body<{ label?: string; expires_in_days?: number; include_history?: boolean; mode?: string }>(req);

  const badMode = enumRefusal('mode', input.mode, SHARE_MODES);
  if (badMode) return badMode;
  const includeHistory = asBoolean(input.include_history);
  if (includeHistory === INVALID) return invalidField('include_history', 'true or false');
  const mode = (input.mode as ShareMode) ?? 'live';

  const target = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [room]);
  if (!target) return fail(404, 'room_not_found', `No room ${room}`);

  const head = await q1<{ m: string | null }>(
    `select max(id)::text as m from squareup.chat_messages where room_id = $1`, [target.id]);
  const chosen = shareWindow(head?.m, { mode, includeHistory: includeHistory ?? false });
  if (!chosen.ok) return fail(400, 'empty_share_window', chosen.message);
  const { min_seq, max_seq } = chosen.window;

  const token = mintShareToken();
  const link = await q1<{ id: string; token: string; created_at: string; expires_at: string | null }>(
    `insert into squareup.chat_share_links (room_id, token, label, min_seq, max_seq, created_by, expires_at)
     values ($1,$2,$3,$4,$5,$6, case when $7::int is null then null else now() + ($7::int * interval '1 day') end)
     returning id, token, created_at, expires_at`,
    [target.id, token, input.label ?? null, min_seq, max_seq, ctx.actor.id, input.expires_in_days ?? null]);

  await logEvent({
    actor_id: ctx.actor.id, kind: 'chat.share_created', to_value: room,
    payload: { mode, min_seq, max_seq },
  });
  return json({
    link: { ...link, url: `${base()}/s/${token}`, mode, min_seq, max_seq },
    warning: mode === 'frozen'
      ? 'Anyone with this link can read this room up to the moment you created it, without signing in. Revoke it to kill it.'
      : 'Anyone with this link can read this room from now on, without signing in. Revoke it to kill it.',
  }, 201);
}

export async function DELETE(req: Request, { params }: { params: Promise<{ room: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  await params;
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return fail(400, 'invalid_request', '`id` query parameter is required.');
  const rows = await q(
    `update squareup.chat_share_links set revoked_at = now() where id = $1 and revoked_at is null returning id`, [id]);
  if (!rows.length) return fail(404, 'link_not_found', 'No such active share link.');
  await logEvent({ actor_id: ctx.actor.id, kind: 'chat.share_revoked' });
  return json({ revoked: id });
}
