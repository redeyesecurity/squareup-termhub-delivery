import { NextResponse } from 'next/server';
import { beginRequest, finishRequest } from '@/lib/logger';
import { resolveShare, shareMessages } from '@/lib/share';
import { shareCursor, shareMode } from '@/lib/share-window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The only unauthenticated read surface in SquareUP. The token is the whole
 * credential, so this route is deliberately narrow: one room, never below the
 * link's floor and never above its ceiling, no writes, and nothing about any
 * other room.
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  // Unauthenticated and therefore never guarded, so the log context starts here
  // (SQ-484). The token itself is in the path and the path is a logged field,
  // which is why `logPath` below is the route shape and not the URL: the token
  // IS the credential, and a credential must not be the thing that makes the
  // record findable.
  beginRequest(req, { logPath: '/api/share/{token}/messages' });
  const { token } = await params;
  const share = await resolveShare(token);
  if (!share) {
    finishRequest(404, { code: 'invalid_link' });
    return NextResponse.json({ error: { code: 'invalid_link', message: 'This link is not valid.' } }, { status: 404 });
  }

  const since = new URL(req.url).searchParams.get('since');
  const limit = 200;
  const messages = await shareMessages(share, since, limit);

  // `done` is what tells a frozen link's viewer to stop asking (SQ-122). The
  // window of a frozen link has an end, and once it has been read there is no
  // answer left to poll for; a live link is never done, because the message it
  // is waiting for has not been said yet.
  const { cursor, done } = shareCursor(share, {
    since,
    lastId: messages.length ? (messages[messages.length - 1] as { id: number }).id : null,
    count: messages.length,
    limit,
  });

  finishRequest(200);
  return NextResponse.json(
    {
      room: { key: share.room_key, name: share.room_name, topic: share.room_topic },
      mode: shareMode(share),
      messages,
      cursor,
      done,
    },
    { headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' } }
  );
}
