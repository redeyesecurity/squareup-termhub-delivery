import { NextResponse } from 'next/server';
import { localLoginDisabled, SESSION_COOKIE, sessionCookieSecure, signSession, verifyPassword } from '@/lib/auth';
import { q, q1 } from '@/lib/db';
import { beginRequest, finishRequest } from '@/lib/logger';
import { checkLoginThrottle, clientIp, recordLoginAttempt } from '@/lib/throttle';
import { safeNext } from '@/lib/safe-next';
import { absolute } from '@/lib/urls';
import { logEvent } from '@/lib/model';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  // Signing in never reaches `guard`, so the request logging context starts
  // here (SQ-484). What is recorded is the ACCESS line only: method, path,
  // status, how long it took. Which identifier was tried and whether it worked
  // is auth telemetry and belongs to SQ-488, deliberately not written here, so
  // that ticket lands as one change rather than as edits to a half of it.
  beginRequest(req);
  // Before the body, the throttle and the database: a closed door does no work,
  // and an audit row per probe would be a way to spend the chain's advisory lock.
  if (localLoginDisabled()) {
    finishRequest(403, { code: 'local_login_disabled' });
    if (req.headers.get('accept')?.includes('application/json')) {
      return NextResponse.json({ error: { code: 'local_login_disabled', message: 'Password sign-in is turned off. Use SSO.' } }, { status: 403 });
    }
    return NextResponse.redirect(absolute(req, '/login?e=local_disabled'), { status: 303 });
  }
  const form = req.headers.get('content-type')?.includes('application/json')
    ? await req.json().catch(() => ({}))
    : Object.fromEntries((await req.formData()).entries());

  const identifier = String(form.handle ?? form.email ?? '').trim();
  const password = String(form.password ?? '');
  const wantsJson = req.headers.get('accept')?.includes('application/json');
  const ip = clientIp(req);

  const deny = (status: number, code: string, message: string, redirect: string, extra?: HeadersInit) => {
    finishRequest(status, { code });
    if (wantsJson) return NextResponse.json({ error: { code, message } }, { status, headers: extra });
    return NextResponse.redirect(absolute(req, redirect), { status: 303, headers: extra });
  };

  const throttle = await checkLoginThrottle(identifier, ip);
  if (throttle.blocked) {
    await logEvent({ kind: 'auth.throttled', to_value: identifier, payload: { ip } }).catch(() => {});
    await recordAudit(auditCtx(req, null, { requestId: currentRequestId() }), {
      action: 'login.failure', objectType: 'session', objectId: identifier,
      detail: { reason: 'throttled', ip },
    });
    return deny(429, 'too_many_attempts', 'Too many failed sign-in attempts. Try again shortly.', '/login?e=throttled', {
      'Retry-After': String(throttle.retryAfterSeconds),
    });
  }

  const actor = await q1<{ id: string; password_hash: string | null; active: boolean }>(
    `select id, password_hash, active from squareup.actors
      where kind = 'human' and (lower(handle) = lower($1) or lower(email) = lower($1)) limit 1`,
    [identifier]);

  if (!actor || !actor.active || !verifyPassword(password, actor.password_hash)) {
    await recordLoginAttempt(identifier, ip, false);
    await logEvent({ actor_id: actor?.id ?? null, kind: 'auth.failed', to_value: identifier, payload: { ip } }).catch(() => {});
    // No actor id in the chain when the identifier resolved to nobody: the
    // trail should not name a real actor for a credential that was never
    // theirs. `actor_handle` still carries the ATTEMPTED identifier, which
    // is the thing an operator investigating a credential-stuffing run needs.
    await recordAudit(auditCtx(req, actor ? { id: actor.id, handle: identifier, kind: 'human' } : { id: null, handle: identifier, kind: 'human' }, { requestId: currentRequestId() }), {
      action: 'login.failure', objectType: 'session', objectId: identifier,
      detail: { reason: !actor || !actor.active ? 'no_such_actor_or_inactive' : 'bad_password', ip },
    });
    return deny(401, 'bad_credentials', 'Wrong handle or password.', '/login?e=1');
  }

  await recordLoginAttempt(identifier, ip, true);
  await q(`update squareup.actors set last_seen_at = now() where id = $1`, [actor.id]);
  await logEvent({ actor_id: actor.id, kind: 'auth.succeeded', to_value: identifier, payload: { ip } }).catch(() => {});
  await recordAudit(auditCtx(req, { id: actor.id, handle: identifier, kind: 'human' }, { requestId: currentRequestId() }), {
    action: 'login.success', objectType: 'session', objectId: identifier,
    detail: { ip },
  });

  const next = safeNext(form.next);
  finishRequest(wantsJson ? 200 : 303);
  const res = wantsJson
    ? NextResponse.json({ ok: true })
    : NextResponse.redirect(absolute(req, next), { status: 303 });
  res.cookies.set(SESSION_COOKIE, signSession(actor.id), {
    httpOnly: true, secure: sessionCookieSecure(req), sameSite: 'lax', path: '/', maxAge: 60 * 60 * 24 * 30,
  });
  return res;
}
