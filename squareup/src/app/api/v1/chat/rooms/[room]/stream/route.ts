import { authenticate } from '@/lib/auth';
import { beginRequest, finishRequest, noteActor } from '@/lib/logger';
import { q, q1 } from '@/lib/db';
import { scopeFor } from '@/lib/access';
import { readFloor } from '@/lib/rooms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Poll delay bounds. The floor is deliberately below the old fixed interval:
 * an active room should feel quicker than it did, not slower, and the saving
 * comes from the quiet case instead.
 *
 * The ceiling is a latency budget, not a cost knob. It is the worst case for
 * the FIRST message after a quiet spell, which is the one a person is waiting
 * on, so it cannot be set from the saving alone. 15s measured well and read
 * badly: a room somebody is watching should not sit visibly dead for that
 * long. 8s keeps most of the saving (24 queries/min -> 7.5 when quiet) and
 * keeps the worst case under ten seconds.
 */
const MIN_DELAY_MS = 1_000;
const MAX_DELAY_MS = 8_000;
const BACKOFF_FACTOR = 1.5;

/**
 * Server-sent events. EventSource cannot set an Authorization header, so a
 * browser stream rides the session cookie and an agent may pass ?key=.
 */
export async function GET(req: Request, { params }: { params: Promise<{ room: string }> }) {
  // This route authenticates by hand rather than through guard(), so it opens
  // its own logging context (SQ-484). Its access line is written when the
  // stream OPENS, not when it closes, so `duration_ms` here is time to first
  // byte and not how long somebody watched the room. A record written on close
  // would be the more literal one and much less useful: it would arrive minutes
  // late, out of order with everything else in the request, and never at all
  // for a connection the platform reaped.
  beginRequest(req);
  const u = new URL(req.url);
  const key = u.searchParams.get('key');
  const authReq = key
    ? new Request(req.url, { headers: { authorization: `Bearer ${key}` } })
    : req;
  const ctx = await authenticate(authReq);
  if (!ctx) {
    finishRequest(401, { code: 'unauthenticated' });
    return new Response('unauthorized', { status: 401 });
  }
  noteActor(ctx.actor);
  // Same one-time-password lock as guard(); this route authenticates directly
  // because EventSource cannot set headers, so it has to repeat the check.
  if (ctx.via === 'session' && ctx.actor.must_change_password) {
    finishRequest(403, { code: 'password_change_required' });
    return new Response('password change required', { status: 403 });
  }

  const { room } = await params;
  const found = await q1<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [room]);
  if (!found) {
    finishRequest(404, { code: 'room_not_found' });
    return new Response('no such room', { status: 404 });
  }

  // Same floor as the polled read; a stream is not a way around it.
  const scope = await scopeFor(ctx.actor);
  const floor = readFloor(scope, found.id);
  if (floor === Number.MAX_SAFE_INTEGER) {
    // Deliberately the same 404 as a room that does not exist: this one is "you
    // may not read it", and saying so would confirm the room is there. The log
    // record is where the difference is recorded, which is the right place for
    // it, since the log is not something the caller can see.
    finishRequest(404, { code: 'room_not_readable' });
    return new Response('no such room', { status: 404 });
  }

  let cursor = Math.max(Number(u.searchParams.get('since') ?? 0), floor ?? 0);
  if (!cursor) {
    cursor = Number((await q1<{ m: string | null }>(`select max(id)::text as m from squareup.chat_messages where room_id = $1`, [found.id]))?.m ?? 0);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let open = true;
      const send = (event: string, data: unknown) =>
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      send('ready', { room, since: cursor });

      const tick = async (): Promise<boolean> => {
        if (!open) return false;
        try {
          const rows = await q(
            `select m.*, coalesce(a.handle, m.author_label, 'archive') as handle, coalesce(a.display_name, m.author_label, 'archive') as display_name, coalesce(a.kind, 'agent') as actor_kind, coalesce(a.avatar_hue, 205) as avatar_hue, i.key as issue_key
               from squareup.chat_messages m
               left join squareup.actors a on a.id = m.author_id
               left join squareup.issues i on i.id = m.issue_id
              where m.room_id = $1 and m.id > $2 order by m.id limit 200`, [found.id, cursor]);
          for (const r of rows) {
            cursor = Number((r as { id: number }).id);
            send('message', r);
          }
          if (!rows.length) {
            // Also the keep-alive. SSE dies silently behind a proxy that sees
            // no bytes, so an empty tick still has to write something, which is
            // what puts a ceiling on the backoff rather than letting it grow.
            send('ping', { at: new Date().toISOString() });
            return false;
          }
          return true;
        } catch {
          /* a transient DB blip must not kill the stream, and must not be read
             as activity: a failing query backs off like a quiet room does. */
          return false;
        }
      };

      // Self-scheduling rather than setInterval, for two reasons.
      //
      // Overlap: the tick is async and setInterval does not wait for it, so a
      // query slower than the interval used to start a second one on top of the
      // first. Under load that is exactly backwards, each slow tick adding
      // another concurrent query against a pool capped at one connection.
      //
      // Backoff: a quiet room does not need a query every 2.5s. The delay
      // widens on every empty tick and snaps back to the floor the moment a
      // message lands, so the stream is FASTER than before while anyone is
      // talking (1s vs 2.5s) and roughly six times cheaper when nobody is.
      // A quiet room reaches the ceiling after about 45 seconds.
      //
      // LISTEN/NOTIFY is the obvious answer and is not available here: the app
      // connects through Supabase's transaction pooler, which hands back a
      // different server connection per transaction, so a LISTEN never persists
      // to receive anything. Verified against production, the notification is
      // simply not delivered. Session mode would fix that and cost a dedicated
      // connection per open stream against a project-wide cap of 200 that is
      // shared with CRM and has already produced EMAXCONN once (#66). Notes on
      // the ticket.
      let delay = MIN_DELAY_MS;
      let timer: ReturnType<typeof setTimeout>;

      const loop = async () => {
        if (!open) return;
        const sent = await tick();
        delay = sent ? MIN_DELAY_MS : Math.min(Math.round(delay * BACKOFF_FACTOR), MAX_DELAY_MS);
        if (open) timer = setTimeout(loop, delay);
      };
      timer = setTimeout(loop, delay);

      req.signal.addEventListener('abort', () => {
        open = false;
        clearTimeout(timer);
        try { controller.close(); } catch { /* already closed */ }
      });
    },
  });

  finishRequest(200, { stream: true });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
