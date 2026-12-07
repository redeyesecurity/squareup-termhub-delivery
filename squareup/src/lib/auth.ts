import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import { q1, q } from './db';
import type { Actor } from './types';

export const SESSION_COOKIE = 'su_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

function secret(): string {
  const s = process.env.SQUAREUP_SESSION_SECRET;
  if (!s) throw new Error('SQUAREUP_SESSION_SECRET is not set');
  return s;
}

/* ------------------------------------------------------------------ passwords */

/**
 * A one-time password an admin hands to a new user. Unambiguous alphabet: no
 * l/1/I/0/O, because somebody is going to read this out loud.
 */
export function generatePassword(words = 4): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzACDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(words * 4);
  let out = '';
  for (let i = 0; i < words * 4; i++) {
    if (i > 0 && i % 4 === 0) out += '-';
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function hashPassword(plain: string): string {
  const salt = randomBytes(16);
  const dk = scryptSync(plain, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
}

export function verifyPassword(plain: string, stored: string | null): boolean {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');
  const dk = scryptSync(plain, salt, expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return dk.length === expected.length && timingSafeEqual(dk, expected);
}

/**
 * Refuses password sign-in (#394), for the day SSO is the only way in. It closes
 * that one door: a session already minted runs to its expiry, and an API key is a
 * different path through `authenticateDetailed` that never reads this. Anything
 * set is on except an explicit off, so a typo in a kill switch leaves it engaged.
 */
export function localLoginDisabled(): boolean {
  const v = (process.env.SQUAREUP_LOCAL_LOGIN_DISABLED ?? '').trim().toLowerCase();
  return v !== '' && !['0', 'false', 'no', 'off'].includes(v);
}

/* -------------------------------------------------------------------- session */

function b64u(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

export function signSession(actorId: string, ttlSeconds: number = SESSION_TTL_SECONDS): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = b64u(JSON.stringify({ sub: actorId, exp }));
  const sig = createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function readSession(token: string | undefined): string | null {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expect = createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof parsed.exp !== 'number' || parsed.exp * 1000 < Date.now()) return null;
    return String(parsed.sub);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------- api keys */

export const KEY_PREFIX = 'su_live_';

export function mintApiKey(): { plaintext: string; prefix: string; hash: string } {
  const raw = randomBytes(24).toString('base64url');
  const plaintext = `${KEY_PREFIX}${raw}`;
  return { plaintext, prefix: plaintext.slice(0, 16), hash: hashApiKey(plaintext) };
}

export function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

/* ---------------------------------------------------------------- resolution */

export interface AuthContext {
  actor: Actor;
  via: 'session' | 'api_key';
  scopes: string[];
  keyId?: string;
}

const ACTOR_COLS = `id, kind, handle, display_name, email, title, avatar_hue, is_admin, active,
                    last_seen_at, must_change_password, access, quarantined_at, quarantine_reason`;

export async function actorById(id: string): Promise<Actor | null> {
  return q1<Actor>(`select ${ACTOR_COLS} from squareup.actors where id = $1 and active`, [id]);
}

/**
 * A key that hashed but whose actor is deactivated (SQ-1220, #298). Distinct
 * from "no such key" so the caller is told the real reason: twenty pooled
 * workers failed with `401 unauthenticated` for an hour while their keys were
 * valid and unrevoked, because `actorById` filters on `active` and a null
 * actor read the same as a null key.
 */
export interface AuthRefusal { refused: 'actor_inactive'; handle: string }

export function isAuthRefusal(x: unknown): x is AuthRefusal {
  return !!x && typeof x === 'object' && (x as AuthRefusal).refused === 'actor_inactive';
}

/** Session cookie only. Used by pages. */
export async function currentActor(): Promise<Actor | null> {
  const jar = await cookies();
  const id = readSession(jar.get(SESSION_COOKIE)?.value);
  if (!id) return null;
  return actorById(id);
}

/** Bearer API key, then session cookie. Used by /api/v1 routes. A refusal
 *  with a reason (deactivated actor behind a valid key) reads as null here;
 *  `guard()` uses `authenticateDetailed` so it can name the reason. */
export async function authenticate(req: Request): Promise<AuthContext | null> {
  const r = await authenticateDetailed(req);
  return isAuthRefusal(r) ? null : r;
}

export async function authenticateDetailed(req: Request): Promise<AuthContext | AuthRefusal | null> {
  const header = req.headers.get('authorization') ?? '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : null;
  const raw = bearer ?? req.headers.get('x-squareup-key');

  if (raw && raw.startsWith(KEY_PREFIX)) {
    const rows = await q<{ actor_id: string; scopes: string[]; id: string }>(
      `select id, actor_id, scopes from squareup.api_keys
        where key_hash = $1 and revoked_at is null
          and (expires_at is null or expires_at > now())`,
      [hashApiKey(raw)]
    );
    if (!rows.length) return null;
    const actor = await actorById(rows[0].actor_id);
    if (!actor) {
      const inactive = await q1<{ handle: string }>(
        `select handle from squareup.actors where id = $1 and not active`, [rows[0].actor_id]);
      return inactive ? { refused: 'actor_inactive', handle: inactive.handle } : null;
    }
    // Fire-and-forget: last_used_at is telemetry, never a gate.
    void q(`update squareup.api_keys set last_used_at = now() where id = $1`, [rows[0].id]).catch(() => {});
    void q(`update squareup.actors set last_seen_at = now() where id = $1`, [actor.id]).catch(() => {});
    return { actor, via: 'api_key', scopes: rows[0].scopes ?? [], keyId: rows[0].id };
  }

  const actor = await currentActor();
  if (!actor) return null;
  return { actor, via: 'session', scopes: ['read', 'write', 'admin'] };
}

export function canWrite(ctx: AuthContext): boolean {
  return ctx.scopes.includes('write') || ctx.scopes.includes('admin');
}

/**
 * Whether the session cookie should carry the Secure flag for this request
 * (#259). Hosted SquareUP is https behind Cloudflare and Netlify, and the flag
 * is what keeps the cookie off the wire in clear. A LAN self-host (SQ-994)
 * served over plain http never gets a Secure cookie back from the browser, so
 * every request after a correct login was anonymous and the UI bounced to
 * /login while the API said 200. The scheme decides: the proxy's
 * x-forwarded-proto, the request URL, or the configured public URL. Anything
 * https stays Secure; only a deployment whose own address is http drops it.
 */
export function sessionCookieSecure(req: Request): boolean {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  try { if (new URL(req.url).protocol === 'https:') return true; } catch { /* fall through */ }
  const pub = process.env.SQUAREUP_PUBLIC_URL?.trim().toLowerCase() ?? '';
  if (pub.startsWith('https:')) return true;
  if (pub.startsWith('http:')) return false;
  return true;
}
