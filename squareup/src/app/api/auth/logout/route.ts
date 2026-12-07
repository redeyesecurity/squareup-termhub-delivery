import { NextResponse } from 'next/server';
import { SESSION_COOKIE, sessionCookieSecure } from '@/lib/auth';
import { beginRequest, finishRequest } from '@/lib/logger';
import { absolute } from '@/lib/urls';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  // No `guard` here either, so the log context is opened by hand (SQ-484).
  beginRequest(req);
  finishRequest(303);
  const res = NextResponse.redirect(absolute(req, '/login'), { status: 303 });
  res.cookies.set(SESSION_COOKIE, '', { httpOnly: true, secure: sessionCookieSecure(req), sameSite: 'lax', path: '/', maxAge: 0 });
  return res;
}

export const GET = POST;
