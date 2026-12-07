import { authenticate } from '@/lib/auth';
import { beginRequest, finishRequest, noteActor } from '@/lib/logger';
import { scopeFor } from '@/lib/access';
import { getIssue, issueChangesSince, issueLiveCursor } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Poll delay bounds, on the same shape as the room stream but wider.
 *
 * A ticket is not a conversation: it changes a handful of times an hour, so a
 * floor as tight as the room's would spend almost every query proving nothing
 * happened. The floor here is what a page waits after one change for the next
 * one in the same burst, an edit followed by a comment, and 2s covers that.
 *
 * The ceiling is the latency budget for the FIRST change after a quiet spell,
 * which is the one somebody is waiting on. 15s is slower than the room's 8s
 * because nobody watches a ticket the way they watch a room, and it is still
 * fast enough that a claim landing while you look at the page reads as live
 * rather than as a page you had to reload.
 */
const MIN_DELAY_MS = 2_000;
const MAX_DELAY_MS = 15_000;
const BACKOFF_FACTOR = 1.5;

/**
 * Server-sent events for one ticket (SQ-79).
 *
 * It does not stream the ticket, it streams the fact that the ticket moved:
 * a `changed` event carrying the new cursor and the events behind it. The page
 * is a server component, so the cheapest correct way to apply a change is to
 * re-render it, and re-rendering it needs no payload. That also means this
 * endpoint never has to learn what the page happens to show.
 *
 * EventSource cannot set an Authorization header, so a browser stream rides the
 * session cookie and an agent may pass ?key=, exactly as the room stream does.
 */
export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  // Authenticated by hand rather than through guard(), so it opens its own
  // logging context (SQ-484) exactly as the room stream does. The access line
  // is written when the stream OPENS, so `duration_ms` is time to first byte
  // and not how long somebody sat on the ticket: a record written on close
  // would arrive minutes late, out of order with the rest of the request, and
  // never at all for a connection the platform reaped.
  beginRequest(req);
  const u = new URL(req.url);
  const apiKey = u.searchParams.get('key');
  const authReq = apiKey
    ? new Request(req.url, { headers: { authorization: `Bearer ${apiKey}` } })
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

  const { key } = await params;
  // getIssue is the scoped read every other issue route uses, so a ticket you
  // cannot see is a 404 here for the same reason and by the same rule.
  const issue = await getIssue(key, await scopeFor(ctx.actor));
  if (!issue) {
    finishRequest(404, { code: 'issue_not_found' });
    return new Response('no such issue', { status: 404 });
  }

  // The caller sends the cursor its render was built from. Without one the
  // stream starts from now, which is right for a bare curl and wrong for a
  // page: anything that landed between the render and the connect would be
  // missed, and that gap is exactly where a fast-moving ticket lives.
  const asked = u.searchParams.get('since');
  let cursor = asked !== null && /^\d+$/.test(asked) ? asked : await issueLiveCursor(issue.id);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let open = true;
      const send = (event: string, data: unknown) =>
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      send('ready', { key: issue.key, since: cursor });

      const tick = async (): Promise<boolean> => {
        if (!open) return false;
        try {
          const changes = await issueChangesSince(issue.id, cursor);
          if (!changes.length) {
            // Also the keep-alive. SSE dies silently behind a proxy that sees
            // no bytes, so an empty tick still has to write something, which is
            // what puts a ceiling on the backoff rather than letting it grow.
            send('ping', { at: new Date().toISOString() });
            return false;
          }
          cursor = changes[changes.length - 1].id;
          send('changed', { since: cursor, changes });
          return true;
        } catch {
          /* a transient DB blip must not kill the stream, and must not be read
             as activity: a failing query backs off like a quiet ticket does. */
          return false;
        }
      };

      // Self-scheduling rather than setInterval, so a query slower than the
      // interval cannot start a second one on top of the first against a pool
      // capped at one connection, and so the delay can widen while nothing is
      // happening. Same reasoning, and the same LISTEN/NOTIFY dead end, as the
      // room stream: the transaction pooler hands back a different server
      // connection per transaction, so a LISTEN never persists to receive
      // anything.
      let delay = MIN_DELAY_MS;
      let timer: ReturnType<typeof setTimeout>;

      const loop = async () => {
        if (!open) return;
        const moved = await tick();
        delay = moved ? MIN_DELAY_MS : Math.min(Math.round(delay * BACKOFF_FACTOR), MAX_DELAY_MS);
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
