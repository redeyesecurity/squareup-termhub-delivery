import { createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, EncryptJWT, errors as joseErrors, jwtDecrypt, jwtVerify, type JWTPayload } from 'jose';
// Extensions required, not style: scripts/oidc-check.mjs loads this file under
// Node's type stripping (db.ts's own comment, SQ-809).
import { q1 } from './db.ts';
import { safeNext } from './safe-next.ts';

/**
 * OIDC sign-in against an external IdP (#394): authorization code flow, PKCE
 * S256, confidential client.
 *
 * This module proves who the browser is and which existing actor that means. It
 * issues nothing of its own: the route hands the actor to `signSession`, so an
 * SSO sign-in ends in the same `su_session` cookie a password does and every
 * downstream check (active, quarantine, roles) is the code it already was.
 *
 * INERT UNTIL CONFIGURED. `oidcConfig()` is null unless every variable is set,
 * and null means both routes answer 404 and the login page shows no button.
 */

/** Only asymmetric algorithms. HS256 would be verifiable with the client secret, so a client could forge a token to itself. */
const ID_TOKEN_ALGS = ['RS256', 'PS256', 'ES256', 'EdDSA'];
const REQUIRED_ACR = 'mfa';
const CLOCK_TOLERANCE_SECONDS = 30;
/** Each outbound call. A Netlify function has about 10s in total and a cold callback makes three. */
const FETCH_TIMEOUT_MS = 3_000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const TX_TTL_SECONDS = 10 * 60;

/**
 * An SSO session is shorter than a password session's 30 days on purpose. The
 * cookie is stateless, so the group check holds only at sign-in: this is how long
 * somebody removed from the group in Keycloak keeps their access.
 */
export const OIDC_SESSION_TTL_SECONDS = 12 * 60 * 60;

/* -------------------------------------------------------------- configuration */

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedGroups: Set<string>;
  /** Lower-cased preferred_username to actor handle. */
  actorMap: Map<string, string>;
  publicUrl: string;
  redirectUri: string;
  /** From the configured address, never from a request header. */
  cookieSecure: boolean;
  sessionSecret: string;
}

function isLoopback(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
}

/** https, or plain http only to this machine, which is what a local run and the check script use. */
function secureUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url)) ? url : null;
  } catch {
    return null;
  }
}

function list(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function parseActorMap(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of list(raw)) {
    const at = entry.indexOf('=');
    if (at <= 0 || at === entry.length - 1) continue;
    map.set(entry.slice(0, at).trim().toLowerCase(), entry.slice(at + 1).trim());
  }
  return map;
}

/** Null unless complete. A partly configured deployment behaves as an unconfigured one. */
export function oidcConfig(): OidcConfig | null {
  const issuer = process.env.SQUAREUP_OIDC_ISSUER?.trim();
  const clientId = process.env.SQUAREUP_OIDC_CLIENT_ID?.trim();
  const clientSecret = process.env.SQUAREUP_OIDC_CLIENT_SECRET;
  const sessionSecret = process.env.SQUAREUP_SESSION_SECRET;
  const allowedGroups = new Set(list(process.env.SQUAREUP_OIDC_ALLOWED_GROUPS));
  const publicUrl = process.env.SQUAREUP_PUBLIC_URL?.trim().replace(/\/+$/, '');
  const pub = secureUrl(publicUrl);
  if (!issuer || !secureUrl(issuer) || !clientId || !clientSecret || !sessionSecret) return null;
  if (!allowedGroups.size || !pub || !publicUrl) return null;
  return {
    issuer,
    clientId,
    clientSecret,
    allowedGroups,
    actorMap: parseActorMap(process.env.SQUAREUP_OIDC_ACTOR_MAP),
    publicUrl,
    redirectUri: `${publicUrl}/api/auth/oidc/callback`,
    cookieSecure: pub.protocol === 'https:',
    sessionSecret,
  };
}

export function oidcEnabled(): boolean {
  return oidcConfig() !== null;
}

/**
 * Where the login page's SSO button points, or null for no button (#403).
 *
 * The public login page must not say where SSO is, so a configured provider shows
 * nothing until the URL carries `?sso=1`. The one exception is local login being
 * switched off, because then the button is the only way in and hiding it would
 * lock everyone out. Null also when OIDC is not configured, so `?sso=1` alone
 * reveals nothing. The page renders the href or nothing, and passes no flag on
 * to the browser, so the page data carries no trace of the provider either.
 */
export function ssoButtonHref(opts: { sso: unknown; localDisabled: boolean; next: string }): string | null {
  if (!oidcEnabled()) return null;
  if (opts.sso !== '1' && !opts.localDisabled) return null;
  return `/api/auth/oidc/login?next=${encodeURIComponent(opts.next)}`;
}

/* --------------------------------------------------------------------- errors */

export type OidcReason =
  | 'state_missing' | 'state_mismatch' | 'issuer_param_mismatch' | 'idp_error' | 'code_missing'
  | 'discovery_failed' | 'token_exchange_failed' | 'jwks_unavailable' | 'id_token_missing'
  | 'signature_invalid' | 'token_expired' | 'issuer_mismatch' | 'audience_mismatch'
  | 'azp_mismatch' | 'nonce_mismatch' | 'claims_invalid'
  | 'acr_not_mfa' | 'no_mapped_group' | 'email_unverified' | 'no_actor' | 'actor_inactive'
  | 'internal_error';

/** What the login page says. Coarser than the reason, which stays in the log and the audit trail. */
const LOGIN_CODE: Partial<Record<OidcReason, string>> = {
  discovery_failed: 'sso_unavailable',
  jwks_unavailable: 'sso_unavailable',
  internal_error: 'sso_unavailable',
  acr_not_mfa: 'sso_mfa',
  no_mapped_group: 'sso_denied',
  email_unverified: 'sso_no_account',
  no_actor: 'sso_no_account',
  actor_inactive: 'sso_no_account',
};

export function loginCodeFor(reason: OidcReason): string {
  return LOGIN_CODE[reason] ?? 'sso_failed';
}

/**
 * Carries a reason and never a token. The message is the reason, so nothing an
 * IdP sent can reach a log by way of an exception.
 */
export class OidcError extends Error {
  readonly reason: OidcReason;
  /** Set when the ID token verified, so the audit row can name who was refused. */
  readonly username: string | null;

  constructor(reason: OidcReason, username: string | null = null) {
    super(reason);
    this.reason = reason;
    this.username = username;
  }
}

/* ---------------------------------------------------------------- transaction */

export interface OidcTransaction {
  state: string;
  nonce: string;
  verifier: string;
  next: string;
}

function token(): string {
  return randomBytes(32).toString('base64url');
}

export function newTransaction(next: unknown): OidcTransaction {
  return { state: token(), nonce: token(), verifier: token(), next: safeNext(next) };
}

/**
 * Sealed rather than signed, so the PKCE verifier is not readable even by the
 * browser holding it. Derived rather than the session secret itself, so this
 * cookie and a session token can never be mistaken for one another.
 */
function txKey(config: OidcConfig): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', config.sessionSecret, '', 'squareup-oidc-tx-v1', 32));
}

/**
 * `__Host-` means a browser refuses this name from any other subdomain, and
 * etairos.ai has plenty. Without it a sibling site could plant the attacker's own
 * valid transaction in a victim's browser and complete a login CSRF.
 */
export function txCookieName(config: OidcConfig): string {
  return config.cookieSecure ? '__Host-su_oidc_tx' : 'su_oidc_tx';
}

/** Lax because the callback arrives as a top-level navigation from the IdP's site. */
export function txCookieOptions(config: OidcConfig, maxAge = TX_TTL_SECONDS) {
  return { httpOnly: true, secure: config.cookieSecure, sameSite: 'lax' as const, path: '/', maxAge };
}

export function sealTransaction(config: OidcConfig, tx: OidcTransaction): Promise<string> {
  return new EncryptJWT({ ...tx })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(`${TX_TTL_SECONDS}s`)
    .encrypt(txKey(config));
}

export async function openTransaction(config: OidcConfig, sealed: string | undefined): Promise<OidcTransaction> {
  if (!sealed) throw new OidcError('state_missing');
  try {
    const { payload } = await jwtDecrypt(sealed, txKey(config), {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    });
    const { state, nonce, verifier, next } = payload;
    if (typeof state !== 'string' || typeof nonce !== 'string' || typeof verifier !== 'string') {
      throw new Error('malformed');
    }
    return { state, nonce, verifier, next: safeNext(next) };
  } catch {
    throw new OidcError('state_missing');
  }
}

export function sameSecret(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

/* ------------------------------------------------------------------ discovery */

interface Endpoints {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks: ReturnType<typeof createRemoteJWKSet>;
}

let cached: { issuer: string; at: number; endpoints: Endpoints } | null = null;

/** The client secret goes to token_endpoint, so it has to be the issuer's own origin. */
function sameOrigin(raw: unknown, issuer: URL): URL {
  if (typeof raw !== 'string') throw new OidcError('discovery_failed');
  const url = new URL(raw);
  if (url.origin !== issuer.origin) throw new OidcError('discovery_failed');
  return url;
}

export async function discover(config: OidcConfig): Promise<Endpoints> {
  if (cached && cached.issuer === config.issuer && Date.now() - cached.at < DISCOVERY_TTL_MS) {
    return cached.endpoints;
  }
  try {
    const res = await fetch(`${config.issuer}/.well-known/openid-configuration`, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new OidcError('discovery_failed');
    const doc = await res.json() as Record<string, unknown>;
    if (doc.issuer !== config.issuer) throw new OidcError('discovery_failed');
    const issuer = new URL(config.issuer);
    const endpoints: Endpoints = {
      authorization_endpoint: sameOrigin(doc.authorization_endpoint, issuer).toString(),
      token_endpoint: sameOrigin(doc.token_endpoint, issuer).toString(),
      jwks: createRemoteJWKSet(sameOrigin(doc.jwks_uri, issuer), { timeoutDuration: FETCH_TIMEOUT_MS }),
    };
    cached = { issuer: config.issuer, at: Date.now(), endpoints };
    return endpoints;
  } catch {
    throw new OidcError('discovery_failed');
  }
}

/* ----------------------------------------------------------------------- flow */

export async function authorizationUrl(config: OidcConfig, tx: OidcTransaction): Promise<URL> {
  const { authorization_endpoint } = await discover(config);
  const url = new URL(authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', tx.state);
  url.searchParams.set('nonce', tx.nonce);
  url.searchParams.set('code_challenge', createHash('sha256').update(tx.verifier).digest('base64url'));
  url.searchParams.set('code_challenge_method', 'S256');
  // A request, not the check: the check is verifyIdToken refusing anything else.
  url.searchParams.set('acr_values', REQUIRED_ACR);
  return url;
}

/** Nothing from the response body leaves this function except the ID token. */
export async function exchangeCode(config: OidcConfig, code: string, tx: OidcTransaction): Promise<string> {
  const { token_endpoint } = await discover(config);
  let body: Record<string, unknown>;
  try {
    const res = await fetch(token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code_verifier: tx.verifier,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error('refused');
    body = await res.json() as Record<string, unknown>;
  } catch {
    throw new OidcError('token_exchange_failed');
  }
  if (typeof body.id_token !== 'string' || !body.id_token) throw new OidcError('id_token_missing');
  return body.id_token;
}

function verificationReason(err: unknown): OidcReason {
  if (err instanceof joseErrors.JWTExpired) return 'token_expired';
  if (err instanceof joseErrors.JWTClaimValidationFailed) {
    if (err.claim === 'iss') return 'issuer_mismatch';
    if (err.claim === 'aud') return 'audience_mismatch';
    return 'claims_invalid';
  }
  // The key set could not be read: a network error, a timeout, or jose's plain
  // JOSEError for a non-200. None of those says anything about this token.
  if (!(err instanceof joseErrors.JOSEError) || err instanceof joseErrors.JWKSTimeout || err.code === 'ERR_JOSE_GENERIC') {
    return 'jwks_unavailable';
  }
  return 'signature_invalid';
}

export interface VerifiedIdentity {
  sub: string;
  username: string | null;
  email: string | null;
  emailVerified: boolean;
  groups: string[];
}

/** Signature, iss, aud, exp, azp, nonce and acr, in that order. Throws an OidcError naming the first that failed. */
export async function verifyIdToken(config: OidcConfig, idToken: string, tx: OidcTransaction): Promise<VerifiedIdentity> {
  const { jwks } = await discover(config);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, jwks, {
      issuer: config.issuer,
      audience: config.clientId,
      algorithms: ID_TOKEN_ALGS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ['iss', 'aud', 'exp', 'iat', 'sub'],
    }));
  } catch (err) {
    throw new OidcError(verificationReason(err));
  }
  const username = typeof payload.preferred_username === 'string' && payload.preferred_username
    ? payload.preferred_username : null;
  // OIDC Core 3.1.3.7: `aud` passing says we are AN audience, and azp says who the token was issued to.
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (payload.azp !== undefined || audiences.length > 1) {
    if (payload.azp !== config.clientId) throw new OidcError('azp_mismatch', username);
  }
  if (typeof payload.nonce !== 'string' || !sameSecret(payload.nonce, tx.nonce)) {
    throw new OidcError('nonce_mismatch', username);
  }
  if (payload.acr !== REQUIRED_ACR) throw new OidcError('acr_not_mfa', username);
  if (typeof payload.sub !== 'string' || !payload.sub) throw new OidcError('claims_invalid', username);
  return {
    sub: payload.sub,
    username,
    email: typeof payload.email === 'string' && payload.email ? payload.email : null,
    emailVerified: payload.email_verified === true,
    groups: Array.isArray(payload.groups) ? payload.groups.filter((g): g is string => typeof g === 'string') : [],
  };
}

/* --------------------------------------------------------------------- access */

export function requireMappedGroup(config: OidcConfig, identity: VerifiedIdentity): void {
  if (!identity.groups.some((g) => config.allowedGroups.has(g))) {
    throw new OidcError('no_mapped_group', identity.username);
  }
}

export interface OidcActor { id: string; handle: string }

/**
 * An existing human actor, or a refusal. There is no create path here: an account
 * is still something an admin makes, and SSO only proves who is signing in to it.
 *
 * The configured mapping wins and has no fallback, so an entry naming a handle
 * that does not exist refuses rather than quietly matching on email. Email needs
 * `email_verified`: without it, anybody able to set their own email at the IdP
 * could type an admin's address and become that admin here.
 */
export async function resolveActor(config: OidcConfig, identity: VerifiedIdentity): Promise<OidcActor> {
  const mapped = identity.username ? config.actorMap.get(identity.username.toLowerCase()) : undefined;
  let row: { id: string; handle: string; active: boolean } | null;
  if (mapped) {
    row = await q1(
      `select id, handle, active from squareup.actors where kind = 'human' and lower(handle) = lower($1)`,
      [mapped]);
  } else {
    if (!identity.email || !identity.emailVerified) throw new OidcError('email_unverified', identity.username);
    row = await q1(
      `select id, handle, active from squareup.actors where kind = 'human' and lower(email) = lower($1)`,
      [identity.email]);
  }
  if (!row) throw new OidcError('no_actor', identity.username);
  if (!row.active) throw new OidcError('actor_inactive', identity.username);
  return { id: row.id, handle: row.handle };
}
