// Extension required, not style: scripts/audit-anchor-run.mjs (SQ-987 slice
// 1) reaches this file through audit.ts, and Node strips rather than
// compiles a script's imports, so an extensionless specifier is a hard
// ERR_MODULE_NOT_FOUND at import time (db.ts's own comment, SQ-809).
import { q, q1 } from './db.ts';

const WINDOW_MINUTES = 15;
const MAX_PER_IP = 12;
const MAX_PER_IDENTIFIER = 6;

/**
 * Unauthenticated /api/v1 attempts per IP per window. Higher than the login
 * caps because a misconfigured agent legitimately burns a handful of 401s
 * finding its key, while a scanner burns hundreds. Rows are namespaced under
 * this identifier so they cannot leak into the login counters, and vice versa.
 */
const MAX_UNAUTH_API_PER_IP = 30;
const UNAUTH_API_IDENTIFIER = 'api:unauth';

/** Netlify sits behind Cloudflare, so the client address is the first hop in x-forwarded-for. */
export function clientIp(req: Request): string {
  return (
    req.headers.get('cf-connecting-ip') ??
    req.headers.get('x-nf-client-connection-ip') ??
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

export interface ThrottleVerdict {
  blocked: boolean;
  retryAfterSeconds: number;
}

/**
 * Counts recent FAILED attempts only, so a working session is never punished for
 * a busy office IP. A success clears the identifier's history.
 */
export async function checkLoginThrottle(identifier: string, ip: string): Promise<ThrottleVerdict> {
  const row = await q1<{ by_ip: number; by_identifier: number }>(
    `select
       count(*) filter (where ip = $2 and identifier <> 'api:unauth')::int as by_ip,
       count(*) filter (where lower(identifier) = lower($1))::int as by_identifier
     from squareup.login_attempts
     where not ok and created_at > now() - ($3::int * interval '1 minute')`,
    [identifier, ip, WINDOW_MINUTES]
  );
  const byIp = row?.by_ip ?? 0;
  const byIdentifier = row?.by_identifier ?? 0;
  const blocked = byIp >= MAX_PER_IP || byIdentifier >= MAX_PER_IDENTIFIER;
  return { blocked, retryAfterSeconds: blocked ? WINDOW_MINUTES * 60 : 0 };
}

export async function recordLoginAttempt(identifier: string, ip: string, ok: boolean) {
  await q(`insert into squareup.login_attempts (identifier, ip, ok) values ($1,$2,$3)`, [identifier, ip, ok]);
  if (ok) {
    await q(`delete from squareup.login_attempts where lower(identifier) = lower($1) and not ok`, [identifier]);
  }
  // Opportunistic prune; the table is a throttle window, not a log.
  if (Math.floor(Date.now() / 1000) % 20 === 0) {
    await q(`delete from squareup.login_attempts where created_at < now() - interval '1 day'`).catch(() => {});
  }
}

/**
 * The edge cannot hold this. Both Cloudflare skips are satisfied by a header
 * the caller writes themselves, so an unauthenticated probe of /api/v1 reaches
 * the origin however the WAF is configured (SQ-256). This is the control that
 * survives that, and it is the same reasoning as the rate-limit note in
 * infra/config.mjs: put it where the edge being bypassed does not matter.
 *
 * Counts only rejected attempts, so a working key is never throttled no matter
 * how busy its IP.
 */
export async function checkUnauthApiThrottle(ip: string): Promise<ThrottleVerdict> {
  const row = await q1<{ n: number }>(
    `select count(*)::int as n
       from squareup.login_attempts
      where not ok and identifier = $1 and ip = $2
        and created_at > now() - ($3::int * interval '1 minute')`,
    [UNAUTH_API_IDENTIFIER, ip, WINDOW_MINUTES]
  );
  const blocked = (row?.n ?? 0) >= MAX_UNAUTH_API_PER_IP;
  return { blocked, retryAfterSeconds: blocked ? WINDOW_MINUTES * 60 : 0 };
}

export async function recordUnauthApiAttempt(ip: string) {
  await q(`insert into squareup.login_attempts (identifier, ip, ok) values ($1,$2,false)`,
    [UNAUTH_API_IDENTIFIER, ip]).catch(() => {});
}
