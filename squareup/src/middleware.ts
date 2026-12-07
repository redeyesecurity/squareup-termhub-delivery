import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { REQUEST_ID_HEADER, requestIdFrom } from '@/lib/log';

/**
 * Route handlers and server components cannot read the request path directly,
 * so it is stamped on the request here. The root layout uses it to leave the
 * app shell off the public share view, which must not show a signed-in viewer
 * a sidebar full of rooms and projects the link does not grant.
 *
 * The request id (SQ-484) is minted here for the same reason: it has to exist
 * before anything the request does, and this is the one place every request
 * passes through. It goes on the request, so every log record raised while
 * handling it can carry the same id, and on the RESPONSE, so the caller holds
 * the id too. That second half is what makes a failed call reportable: a person
 * or an agent can quote `x-request-id` and have somebody find the line, instead
 * of describing what they were doing at the time.
 *
 * A caller's own id is reused when it is one we are willing to repeat, so a
 * trace that starts in another service stays one trace. `requestIdFrom` decides
 * that, because an inbound header is untrusted input that ends up in a log line
 * and a database column.
 */
export function middleware(req: NextRequest) {
  const headers = new Headers(req.headers);
  headers.set('x-squareup-path', req.nextUrl.pathname);
  const requestId = requestIdFrom(req.headers.get(REQUEST_ID_HEADER));
  headers.set(REQUEST_ID_HEADER, requestId);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set(REQUEST_ID_HEADER, requestId);
  return res;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|mark-|logo|icon|apple-icon).*)'],
};
