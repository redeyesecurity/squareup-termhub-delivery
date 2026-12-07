#!/usr/bin/env node
/**
 * SSO sign-in, driven through the real route handlers (#394).
 *
 * Nothing under test is reimplemented here. The handlers are the files Next
 * serves, the HTTP provider is real (scripts/lib/oidc-fake-idp.mjs), and db.ts is
 * production's: only the pool underneath it is swapped, the same global it caches
 * its own in. Every refusal is the WORKING flow with a single thing changed, and
 * the working flow is asserted first, so a refusal cannot pass because something
 * else broke. Each asserts the reason as well as the absence of a session: the
 * reason is what shows it failed for the right cause.
 *
 *   node --experimental-strip-types scripts/oidc-check.mjs
 */
import { randomUUID } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installNextRouteHooks } from './lib/next-route-hooks.mjs';
import { startFakeIdp } from './lib/oidc-fake-idp.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

installNextRouteHooks(ROOT);

let failed = 0;
function check(name, ok, detail = '') {
  console.info(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` :: ${detail}` : ''}`);
  if (!ok) failed += 1;
}

/* ------------------------------------------------------------ environment */

const CLIENT_SECRET = `client-secret-${randomUUID()}`;
const PUBLIC_URL = 'https://squareup.example.test';
const REDIRECT_URI = `${PUBLIC_URL}/api/auth/oidc/callback`;
const GROUP = 'squareup-users';

const idp = await startFakeIdp({ clientId: 'squareup', clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI });

const OIDC_ENV = {
  SQUAREUP_OIDC_ISSUER: idp.issuer,
  SQUAREUP_OIDC_CLIENT_ID: 'squareup',
  SQUAREUP_OIDC_CLIENT_SECRET: CLIENT_SECRET,
  SQUAREUP_OIDC_ALLOWED_GROUPS: `${GROUP},other-group`,
  SQUAREUP_OIDC_ACTOR_MAP: 'mapped.user=mapped,dangling.user=no-such-handle,agent.user=fleet-agent',
};
function setOidcEnv(on) {
  for (const [k, v] of Object.entries(OIDC_ENV)) {
    if (on) process.env[k] = v; else delete process.env[k];
  }
}
Object.assign(process.env, {
  SQUAREUP_SESSION_SECRET: `session-secret-${randomUUID()}`,
  SQUAREUP_PUBLIC_URL: PUBLIC_URL,
  SQUAREUP_DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused',
  // Stdout only, so the capture below sees everything and `after()` is not reached.
  SQUAREUP_LOG_SINK: 'stdout',
  SQUAREUP_LOG_LEVEL: 'info',
});
setOidcEnv(true);
delete process.env.SQUAREUP_LOCAL_LOGIN_DISABLED;

/* ---------------------------------------------- the database, under db.ts */

const { hashPassword, hashApiKey, readSession, SESSION_COOKIE } = await importSrc('lib/auth.ts');

const API_KEY = 'su_live_oidccheckkeyoidccheckkeyoidccheck';
const ACTORS = [
  { id: '00000000-0000-0000-0000-000000000001', kind: 'human', handle: 'matt', email: 'matt@example.test', active: true, password_hash: hashPassword('correct-horse-battery') },
  { id: '00000000-0000-0000-0000-000000000002', kind: 'human', handle: 'mapped', email: 'someone-else@example.test', active: true, password_hash: null },
  { id: '00000000-0000-0000-0000-000000000003', kind: 'human', handle: 'gone', email: 'gone@example.test', active: false, password_hash: null },
  // An agent holding an email: SSO must never become one.
  { id: '00000000-0000-0000-0000-000000000004', kind: 'agent', handle: 'fleet-agent', email: 'agent@example.test', active: true, password_hash: null, is_admin: false, access: 'member', must_change_password: false },
];
const KEYS = [{ id: 'key-1', actor_id: ACTORS[3].id, key_hash: hashApiKey(API_KEY), scopes: ['read', 'write'], revoked_at: null }];

const db = { audit: [], events: [], statements: [] };

/**
 * Answers by reading the WHERE clause rather than matching one literal query, so
 * dropping `kind = 'human'` from production's lookup returns the agent row, and
 * the test below goes red. A kinder fake would pass that mutation.
 */
function answer(text, params = []) {
  db.statements.push(text);
  if (/squareup\.actors/.test(text) && /^\s*select/i.test(text)) {
    let rows = ACTORS;
    if (/kind = 'human'/.test(text)) rows = rows.filter((a) => a.kind === 'human');
    if (/lower\(handle\) = lower\(\$1\) or lower\(email\) = lower\(\$1\)/.test(text)) {
      rows = rows.filter((a) => a.handle.toLowerCase() === String(params[0]).toLowerCase() || a.email.toLowerCase() === String(params[0]).toLowerCase());
    } else if (/lower\(handle\) = lower\(\$1\)/.test(text)) {
      rows = rows.filter((a) => a.handle.toLowerCase() === String(params[0]).toLowerCase());
    } else if (/lower\(email\) = lower\(\$1\)/.test(text)) {
      rows = rows.filter((a) => a.email.toLowerCase() === String(params[0]).toLowerCase());
    } else if (/where id = \$1/.test(text)) {
      rows = rows.filter((a) => a.id === params[0]);
    } else return [];
    if (/\band active\b/.test(text)) rows = rows.filter((a) => a.active);
    return rows;
  }
  if (/from squareup\.api_keys/.test(text)) return KEYS.filter((k) => k.key_hash === params[0] && !k.revoked_at);
  if (/insert into squareup\.audit_events/.test(text)) {
    db.audit.push({ action: params[6], objectId: params[8], actorId: params[3], detail: JSON.parse(params[13]) });
    return [];
  }
  if (/insert into squareup\.events/.test(text)) { db.events.push({ actorId: params[2], kind: params[3], payload: params[7] }); return []; }
  return [];
}
const fakeClient = { query: async (t, p) => ({ rows: answer(t, p) }), release() {} };
globalThis.__squareupPool = { query: fakeClient.query, connect: async () => fakeClient };

/* ------------------------------------------------------------ the capture */

const logged = [];
for (const m of ['log', 'warn', 'error']) {
  const real = console[m];
  console[m] = (...args) => { logged.push(args.join(' ')); if (process.env.OIDC_CHECK_VERBOSE) real(...args); };
}

/* ------------------------------------------------------- production code */

async function importSrc(rel) {
  return import(pathToFileURL(join(ROOT, 'src', rel)).href);
}
const { NextRequest } = await import('next/server.js');
const oidcLogin = await importSrc('app/api/auth/oidc/login/route.ts');
const oidcCallback = await importSrc('app/api/auth/oidc/callback/route.ts');
const localLogin = await importSrc('app/api/auth/login/route.ts');
const { guard, isResponse } = await importSrc('lib/api.ts');
const { safeNext } = await importSrc('lib/safe-next.ts');
const { OIDC_SESSION_TTL_SECONDS, oidcConfig, oidcEnabled, ssoButtonHref, sealTransaction, newTransaction, openTransaction } = await importSrc('lib/oidc.ts');

/** A fresh async scope per request, as a real server gives: the logger's request context lives in one. */
function serve(handler, req) {
  return new AsyncResource('oidc-check').runInAsyncScope(() => handler(req));
}
function request(path, { cookie, ...init } = {}) {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  return new NextRequest(`${PUBLIC_URL}${path}`, { ...init, headers });
}
function setCookies(res) {
  const out = new Map();
  for (const line of res.headers.getSetCookie()) {
    const [pair, ...attrs] = line.split('; ');
    const at = pair.indexOf('=');
    out.set(pair.slice(0, at), { value: pair.slice(at + 1), attrs: attrs.map((a) => a.toLowerCase()), line });
  }
  return out;
}

/* --------------------------------------------------------------- the flow */

const NOW = () => Math.floor(Date.now() / 1000);
function goodClaims(authorize) {
  return {
    iss: idp.issuer,
    aud: 'squareup',
    azp: 'squareup',
    sub: 'kc-user-1',
    iat: NOW(),
    exp: NOW() + 300,
    nonce: authorize.get('nonce'),
    acr: 'mfa',
    groups: [GROUP],
    preferred_username: 'matt',
    email: 'matt@example.test',
    email_verified: true,
  };
}

/** One sign-in. `claims` edits the good claim set, `sign` replaces signing, `query` edits the callback's query. */
async function signIn({ next = '/board', claims = (c) => c, signer, query = (q) => q, cookie = (c) => c } = {}) {
  const start = await serve(oidcLogin.GET, request(`/api/auth/oidc/login?next=${encodeURIComponent(next)}`));
  const authorize = new URL(start.headers.get('location')).searchParams;
  const startCookies = setCookies(start);
  const tx = startCookies.get('__Host-su_oidc_tx');
  const code = await idp.issueCode(authorize, claims(goodClaims(authorize)), { signer });
  const q = query(new URLSearchParams({ code, state: authorize.get('state'), iss: idp.issuer }));
  const auditBefore = db.audit.length;
  const logBefore = logged.length;
  const res = await serve(oidcCallback.GET, request(`/api/auth/oidc/callback?${q}`, { cookie: cookie(`__Host-su_oidc_tx=${tx.value}`) }));
  const location = new URL(res.headers.get('location'), PUBLIC_URL);
  const lines = logged.slice(logBefore).join('\n');
  const reason = /"code":"([a-z_]+)"/.exec(lines)?.[1] ?? null;
  return { start, authorize, tx, res, location, cookies: setCookies(res), audit: db.audit.slice(auditBefore), reason, code };
}

function refused(name, outcome, reason, loginCode) {
  const session = outcome.cookies.get(SESSION_COOKIE);
  check(`${name}: no session`, !session, 'a session cookie was set');
  check(`${name}: reason is ${reason}`, outcome.reason === reason, `got ${outcome.reason}`);
  check(`${name}: login page says ${loginCode}`,
    outcome.location.pathname === '/login' && outcome.location.searchParams.get('e') === loginCode, outcome.location.href);
  check(`${name}: transaction is spent`, outcome.cookies.get('__Host-su_oidc_tx')?.attrs.includes('max-age=0'));
}

/* -------------------------------------------------------- the working flow */

{
  const ok = await signIn({ next: '/p/SQ/board?x=1' });
  const a = ok.authorize;
  check('start: response_type is code', a.get('response_type') === 'code');
  check('start: client id', a.get('client_id') === 'squareup');
  check('start: redirect_uri is the public callback', a.get('redirect_uri') === REDIRECT_URI);
  check('start: PKCE is S256', a.get('code_challenge_method') === 'S256' && (a.get('code_challenge') ?? '').length === 43);
  check('start: state and nonce are present and differ', a.get('state')?.length >= 32 && a.get('nonce')?.length >= 32 && a.get('state') !== a.get('nonce'));
  check('start: asks for mfa', a.get('acr_values') === 'mfa');
  const attrs = ok.tx.attrs;
  check('start: transaction cookie is __Host-, Secure, HttpOnly, Lax, Path=/',
    attrs.includes('secure') && attrs.includes('httponly') && attrs.includes('samesite=lax') && attrs.includes('path=/') && !attrs.some((x) => x.startsWith('domain')),
    ok.tx.line);
  check('start: the verifier is not readable in the cookie', ok.tx.value.split('.').length === 5, 'not a JWE');
  check('start: no-store', ok.start.headers.get('cache-control') === 'no-store');

  check('callback: goes to the requested path', ok.res.status === 303 && ok.location.href === `${PUBLIC_URL}/p/SQ/board?x=1`, ok.location.href);
  const session = ok.cookies.get(SESSION_COOKIE);
  check('callback: mints the existing su_session cookie for the existing actor', readSession(session?.value) === ACTORS[0].id);
  check('callback: session cookie is Secure, HttpOnly, Lax, Path=/',
    ['secure', 'httponly', 'samesite=lax', 'path=/'].every((x) => session?.attrs.includes(x)), session?.line);
  check('callback: session lasts the SSO lifetime', session?.attrs.includes(`max-age=${OIDC_SESSION_TTL_SECONDS}`), session?.line);
  check('callback: writes login.success to the audit chain', ok.audit.length === 1 && ok.audit[0].action === 'login.success' && ok.audit[0].detail.via === 'oidc' && ok.audit[0].actorId === ACTORS[0].id);
  check('callback: transaction is spent', ok.cookies.get('__Host-su_oidc_tx')?.attrs.includes('max-age=0'));
  check('email match is case-insensitive', readSession((await signIn({ claims: (c) => ({ ...c, email: 'MATT@example.test' }) })).cookies.get(SESSION_COOKIE)?.value) === ACTORS[0].id);
  check('any configured group is enough', readSession((await signIn({ claims: (c) => ({ ...c, groups: ['unrelated', 'other-group'] }) })).cookies.get(SESSION_COOKIE)?.value) === ACTORS[0].id);
  check('a token without azp and with one audience is fine', readSession((await signIn({ claims: ({ azp, ...c }) => c })).cookies.get(SESSION_COOKIE)?.value) === ACTORS[0].id);
  check('a callback with no iss parameter is fine', readSession((await signIn({ query: (q) => { q.delete('iss'); return q; } })).cookies.get(SESSION_COOKIE)?.value) === ACTORS[0].id);
}

/* ---------------------------------------------------------------- browser binding */

refused('forged state', await signIn({ query: (q) => { q.set('state', 'attacker-chosen-state'); return q; } }), 'state_mismatch', 'sso_failed');
refused('no state', await signIn({ query: (q) => { q.delete('state'); return q; } }), 'state_mismatch', 'sso_failed');
refused('no transaction cookie (a code delivered to a browser that never started)', await signIn({ cookie: () => '' }), 'state_missing', 'sso_failed');
refused('tampered transaction cookie', await signIn({ cookie: (c) => `${c.slice(0, -4)}AAAA` }), 'state_missing', 'sso_failed');
{
  // The login CSRF itself: the attacker's own complete, valid response replayed in the victim's browser.
  const attacker = await signIn();
  const victimStart = await serve(oidcLogin.GET, request('/api/auth/oidc/login'));
  const victimTx = setCookies(victimStart).get('__Host-su_oidc_tx');
  const fresh = await idp.issueCode(attacker.authorize, goodClaims(attacker.authorize));
  const q = new URLSearchParams({ code: fresh, state: attacker.authorize.get('state') });
  const calls = idp.seen.tokenCalls;
  const logBefore = logged.length;
  const res = await serve(oidcCallback.GET, request(`/api/auth/oidc/callback?${q}`, { cookie: `__Host-su_oidc_tx=${victimTx.value}` }));
  check('login CSRF: attacker response in a victim browser sets no session', !setCookies(res).get(SESSION_COOKIE));
  check('login CSRF: refused as state_mismatch', logged.slice(logBefore).join('\n').includes('"code":"state_mismatch"'));
  check('login CSRF: the code is never spent', idp.seen.tokenCalls === calls);
}
{
  const config = oidcConfig();
  const sealed = await sealTransaction(config, newTransaction('/x'));
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + 11 * 60 * 1000); }
    static now() { return RealDate.now() + 11 * 60 * 1000; }
  };
  let why = null;
  try { await openTransaction(config, sealed); } catch (e) { why = e.reason; }
  globalThis.Date = RealDate;
  check('a transaction older than ten minutes is refused', why === 'state_missing', String(why));
  check('...and is good inside that window', (await openTransaction(config, sealed)).next === '/x');
}
refused('another issuer in the response (mix-up)', await signIn({ query: (q) => { q.set('iss', 'https://evil.example/realm'); return q; } }), 'issuer_param_mismatch', 'sso_failed');
refused('IdP reports an error', await signIn({ query: (q) => { q.delete('code'); q.set('error', 'access_denied'); return q; } }), 'idp_error', 'sso_failed');
refused('no code', await signIn({ query: (q) => { q.delete('code'); return q; } }), 'code_missing', 'sso_failed');
refused('a code the IdP refuses', await signIn({ query: (q) => { q.set('code', 'not-a-real-code'); return q; } }), 'token_exchange_failed', 'sso_failed');
{
  // PKCE is checked by the IdP against a real verifier: another transaction's verifier fails it.
  const a = await signIn();
  const start2 = await serve(oidcLogin.GET, request('/api/auth/oidc/login'));
  const b = new URL(start2.headers.get('location')).searchParams;
  const code = await idp.issueCode(a.authorize, goodClaims(b));
  const before = idp.seen.refused.length;
  const res = await serve(oidcCallback.GET, request(`/api/auth/oidc/callback?${new URLSearchParams({ code, state: b.get('state') })}`,
    { cookie: `__Host-su_oidc_tx=${setCookies(start2).get('__Host-su_oidc_tx').value}` }));
  check('PKCE: a code bound to another challenge sets no session', !setCookies(res).get(SESSION_COOKIE));
  check('PKCE: the provider refused it on the verifier', idp.seen.refused[before] === 'pkce', String(idp.seen.refused[before]));
}

/* ---------------------------------------------------------------- the ID token */

refused('wrong nonce', await signIn({ claims: (c) => ({ ...c, nonce: 'not-the-nonce' }) }), 'nonce_mismatch', 'sso_failed');
refused('no nonce', await signIn({ claims: ({ nonce, ...c }) => c }), 'nonce_mismatch', 'sso_failed');
refused('expired token', await signIn({ claims: (c) => ({ ...c, iat: NOW() - 600, exp: NOW() - 300 }) }), 'token_expired', 'sso_failed');
refused('no exp', await signIn({ claims: ({ exp, ...c }) => c }), 'claims_invalid', 'sso_failed');
refused('wrong audience', await signIn({ claims: (c) => ({ ...c, aud: 'some-other-client', azp: 'some-other-client' }) }), 'audience_mismatch', 'sso_failed');
refused('audience includes us but was issued to another client', await signIn({ claims: (c) => ({ ...c, aud: ['squareup', 'other'], azp: 'other' }) }), 'azp_mismatch', 'sso_failed');
refused('several audiences and no azp', await signIn({ claims: ({ azp, ...c }) => ({ ...c, aud: ['squareup', 'other'] }) }), 'azp_mismatch', 'sso_failed');
refused('wrong issuer', await signIn({ claims: (c) => ({ ...c, iss: 'https://evil.example/realm' }) }), 'issuer_mismatch', 'sso_failed');
refused('acr pwd', await signIn({ claims: (c) => ({ ...c, acr: 'pwd' }) }), 'acr_not_mfa', 'sso_mfa');
refused('acr 1', await signIn({ claims: (c) => ({ ...c, acr: '1' }) }), 'acr_not_mfa', 'sso_mfa');
refused('acr MFA in the wrong case', await signIn({ claims: (c) => ({ ...c, acr: 'MFA' }) }), 'acr_not_mfa', 'sso_mfa');
refused('no acr', await signIn({ claims: ({ acr, ...c }) => c }), 'acr_not_mfa', 'sso_mfa');

const { exportPKCS8, importPKCS8, SignJWT, UnsecuredJWT } = await import('jose');
refused('signed by a key the realm does not publish, under its kid', await signIn({
  signer: (claims, { rogueKey }) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'good' }).sign(rogueKey),
}), 'signature_invalid', 'sso_failed');
refused('really signed by the realm, under an algorithm not on the list', await signIn({
  // A WebCrypto key is bound to its hash, so the same key material is re-imported for RS384.
  signer: async (claims, { realmKey }) => new SignJWT(claims).setProtectedHeader({ alg: 'RS384', kid: 'good' })
    .sign(await importPKCS8(await exportPKCS8(realmKey), 'RS384')),
}), 'signature_invalid', 'sso_failed');
refused('signed with the client secret (HS256 confusion)', await signIn({
  signer: (claims) => new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: 'good' }).sign(new TextEncoder().encode(CLIENT_SECRET)),
}), 'signature_invalid', 'sso_failed');
refused('unsigned (alg none)', await signIn({
  signer: (claims) => new UnsecuredJWT(claims).encode(),
}), 'signature_invalid', 'sso_failed');

/* ---------------------------------------------------------------------- access */

{
  const before = db.statements.length;
  const out = await signIn({ claims: (c) => ({ ...c, groups: ['staff', 'squareup-users-not', 'SQUAREUP-USERS'] }) });
  refused('no mapped group', out, 'no_mapped_group', 'sso_denied');
  check('no mapped group: the actor table is not even consulted',
    !db.statements.slice(before).some((s) => /select id, handle, active from squareup\.actors/.test(s)));
  check('no mapped group: audited as a failure naming who', out.audit[0]?.action === 'login.failure' && out.audit[0]?.detail.reason === 'no_mapped_group' && out.audit[0]?.objectId === 'matt');
  check('no mapped group: no actor is created', !db.statements.slice(before).some((s) => /insert into squareup\.actors/.test(s)));
}
refused('no groups claim', await signIn({ claims: ({ groups, ...c }) => c }), 'no_mapped_group', 'sso_denied');
refused('groups claim is not a list', await signIn({ claims: (c) => ({ ...c, groups: GROUP }) }), 'no_mapped_group', 'sso_denied');
{
  const before = db.statements.length;
  const out = await signIn({ claims: (c) => ({ ...c, email: 'nobody@example.test', preferred_username: 'nobody' }) });
  refused('in the group but no actor', out, 'no_actor', 'sso_no_account');
  check('no actor: nothing is auto-created', !db.statements.slice(before).some((s) => /insert into squareup\.actors/.test(s)));
}
refused('email not verified, though it matches an actor', await signIn({ claims: (c) => ({ ...c, email_verified: false }) }), 'email_unverified', 'sso_no_account');
refused('email_verified as the string "true"', await signIn({ claims: (c) => ({ ...c, email_verified: 'true' }) }), 'email_unverified', 'sso_no_account');
refused('no email', await signIn({ claims: ({ email, ...c }) => c }), 'email_unverified', 'sso_no_account');
refused('deactivated actor', await signIn({ claims: (c) => ({ ...c, email: 'gone@example.test' }) }), 'actor_inactive', 'sso_no_account');
refused('an agent holding that email', await signIn({ claims: (c) => ({ ...c, email: 'agent@example.test' }) }), 'no_actor', 'sso_no_account');
check('configured mapping wins over a matching email',
  readSession((await signIn({ claims: (c) => ({ ...c, preferred_username: 'Mapped.User' }) })).cookies.get(SESSION_COOKIE)?.value) === ACTORS[1].id);
refused('configured mapping to a handle that does not exist does not fall back to email',
  await signIn({ claims: (c) => ({ ...c, preferred_username: 'dangling.user' }) }), 'no_actor', 'sso_no_account');
refused('configured mapping cannot reach an agent', await signIn({ claims: (c) => ({ ...c, preferred_username: 'agent.user' }) }), 'no_actor', 'sso_no_account');

/* --------------------------------------------------------------- open redirect */

const HOSTILE = [
  '//evil.example', '///evil.example', '/\\evil.example', '\\\\evil.example', '/\t/evil.example', '/\n/evil.example',
  'https://evil.example', 'javascript:alert(1)', 'evil.example', '/.//evil.example', '/x/..//evil.example', '/%0a/../..//evil.example',
];
for (const value of HOSTILE) {
  const out = await signIn({ next: value });
  check(`SSO next ${JSON.stringify(value)} stays on the site`, out.location.origin === PUBLIC_URL, out.location.href);
  check(`safeNext ${JSON.stringify(value)} never yields a host`, new URL(safeNext(value), PUBLIC_URL).origin === PUBLIC_URL && !safeNext(value).startsWith('//'), safeNext(value));
}
check('safeNext refuses a non-string (a repeated query parameter)', safeNext(['/a', '/b']) === '/');
check('safeNext keeps an ordinary path, query and fragment', safeNext('/p/SQ/board?x=1#y') === '/p/SQ/board?x=1#y');
check('safeNext uses the caller\'s fallback', safeNext('//evil.example', '/settings') === '/settings');
{
  // The hostile value inside a validly sealed transaction: the callback re-checks rather than trusting the seal.
  const config = oidcConfig();
  const tx = { ...newTransaction('/'), next: '//evil.example' };
  const sealed = await sealTransaction(config, tx);
  const authorize = new URLSearchParams({ nonce: tx.nonce, code_challenge: (await import('node:crypto')).createHash('sha256').update(tx.verifier).digest('base64url') });
  const code = await idp.issueCode(authorize, goodClaims(authorize));
  const res = await serve(oidcCallback.GET, request(`/api/auth/oidc/callback?${new URLSearchParams({ code, state: tx.state })}`, { cookie: `__Host-su_oidc_tx=${sealed}` }));
  check('a hostile next inside a sealed transaction still lands on the site',
    new URL(res.headers.get('location')).href === `${PUBLIC_URL}/`, res.headers.get('location'));
}

/* ---------------------------------------------------------- nothing in the logs */

{
  const out = await signIn();
  const failure = await signIn({ claims: (c) => ({ ...c, acr: 'pwd' }) });
  const everything = [...logged, JSON.stringify(db.audit), JSON.stringify(db.events)].join('\n');
  const secrets = {
    'client secret': CLIENT_SECRET,
    'session secret': process.env.SQUAREUP_SESSION_SECRET,
    'authorization code': out.code,
    state: out.authorize.get('state'),
    nonce: out.authorize.get('nonce'),
    'failed flow code': failure.code,
    'access token': 'access-token-never-logged',
    'refresh token': 'refresh-token-never-logged',
    'session cookie': out.cookies.get(SESSION_COOKIE).value,
    'transaction cookie': out.tx.value,
  };
  check('the capture is not empty, so the absence below means something', logged.length > 20 && /api\/auth\/oidc\/callback/.test(everything));
  for (const [name, value] of Object.entries(secrets)) {
    check(`logs and audit carry no ${name}`, !everything.includes(value));
  }
  check('logs and audit carry no ID token', !/eyJ[\w-]+\.eyJ/.test(everything));
}

/* --------------------------------------------------------- unavailable provider */

{
  const elsewhere = await startFakeIdp({ clientId: 'squareup', clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI, discoveryIssuer: 'https://evil.example/realm' });
  process.env.SQUAREUP_OIDC_ISSUER = elsewhere.issuer;
  const res = await serve(oidcLogin.GET, request('/api/auth/oidc/login'));
  const loc = new URL(res.headers.get('location'));
  check('a discovery document naming another issuer is refused', loc.origin === PUBLIC_URL && loc.searchParams.get('e') === 'sso_unavailable', loc.href);
  check('...and sets no transaction', !setCookies(res).get('__Host-su_oidc_tx'));
  await elsewhere.stop();
  process.env.SQUAREUP_OIDC_ISSUER = idp.issuer;
}

/* ------------------------------------------- inert until configured, in full */

for (const missing of Object.keys(OIDC_ENV).filter((k) => k !== 'SQUAREUP_OIDC_ACTOR_MAP')) {
  const saved = process.env[missing];
  delete process.env[missing];
  check(`without ${missing}, OIDC is off`, !oidcEnabled());
  const login = await serve(oidcLogin.GET, request('/api/auth/oidc/login'));
  const callback = await serve(oidcCallback.GET, request('/api/auth/oidc/callback?code=x&state=y'));
  check(`without ${missing}, both routes answer 404`, login.status === 404 && callback.status === 404, `${login.status} ${callback.status}`);
  process.env[missing] = saved;
}
{
  process.env.SQUAREUP_OIDC_ISSUER = 'http://sso.example.test/realm';
  check('a plain http issuer off this machine leaves OIDC off', !oidcEnabled());
  process.env.SQUAREUP_OIDC_ISSUER = idp.issuer;
  process.env.SQUAREUP_PUBLIC_URL = 'http://squareup.example.test';
  check('a plain http public URL off this machine leaves OIDC off', !oidcEnabled());
  process.env.SQUAREUP_PUBLIC_URL = PUBLIC_URL;
  check('the check ends this block with OIDC on', oidcEnabled());
}

/* ------------------------------------------- the login page does not say where SSO is (#403) */

{
  const NEXT = '/board';
  const want = `/api/auth/oidc/login?next=${encodeURIComponent(NEXT)}`;
  const href = (sso, localDisabled = false) => ssoButtonHref({ sso, localDisabled, next: NEXT });
  check('configured, no ?sso: no button', oidcEnabled() && href(undefined) === null, String(href(undefined)));
  check('configured, ?sso=1: the button points at the login route', href('1') === want, String(href('1')));
  for (const other of ['0', '', 'true', 'yes', ['1', '1']]) {
    check(`configured, ?sso=${JSON.stringify(other)}: no button`, href(other) === null, String(href(other)));
  }
  check('configured, local login disabled, no ?sso: the button shows so nobody is locked out', href(undefined, true) === want, String(href(undefined, true)));
  setOidcEnv(false);
  check('not configured, ?sso=1: no button, so the param reveals nothing', href('1') === null && href('1', true) === null);
  setOidcEnv(true);

  // The page must route through the helper and hold no second, ungated copy of the test.
  const page = readFileSync(join(ROOT, 'src/app/login/page.tsx'), 'utf8');
  check('login page takes its button from ssoButtonHref', /ssoButtonHref\(\{\s*sso,/.test(page));
  check('login page does not test oidcEnabled itself', !/oidcEnabled/.test(page));
  check('login page hands the browser no SSO flag or provider value', !/oidcConfig|OIDC_|issuer/i.test(page));
}

/* ----------------------------------------------------------- local login, and keys */

function passwordLogin(next = '/board') {
  const form = new URLSearchParams({ handle: 'matt', password: 'correct-horse-battery', next });
  return serve(localLogin.POST, request('/api/auth/login', {
    method: 'POST', body: form, headers: { 'content-type': 'application/x-www-form-urlencoded' },
  }));
}
function apiCall(headers) {
  return serve((req) => guard(req), request('/api/v1/issues', { headers }));
}
async function keyStillWorks(label) {
  const viaBearer = await apiCall({ authorization: `Bearer ${API_KEY}` });
  check(`${label}: Authorization: Bearer key authenticates`, !isResponse(viaBearer) && viaBearer.via === 'api_key' && viaBearer.actor.handle === 'fleet-agent', isResponse(viaBearer) ? String(viaBearer.status) : '');
  const viaHeader = await apiCall({ 'x-squareup-key': API_KEY });
  check(`${label}: X-Squareup-Key authenticates`, !isResponse(viaHeader) && viaHeader.via === 'api_key');
  const write = await serve((req) => guard(req, { write: true }), request('/api/v1/issues', { method: 'POST', headers: { authorization: `Bearer ${API_KEY}` } }));
  check(`${label}: a key's write scope still holds`, !isResponse(write) && write.scopes.includes('write'));
  const wrong = await apiCall({ authorization: 'Bearer su_live_not-a-real-key' });
  check(`${label}: and a wrong key is still a 401, so the above is not vacuous`, isResponse(wrong) && wrong.status === 401, isResponse(wrong) ? String(wrong.status) : 'authenticated');
}

{
  const res = await passwordLogin();
  check('flag unset: password login works', res.status === 303 && readSession(setCookies(res).get(SESSION_COOKIE)?.value) === ACTORS[0].id, String(res.status));
  check('flag unset: a password session keeps its 30 days', setCookies(res).get(SESSION_COOKIE)?.attrs.includes(`max-age=${60 * 60 * 24 * 30}`));
  check('flag unset: password login honours an ordinary next', res.headers.get('location') === `${PUBLIC_URL}/board`, res.headers.get('location'));
  for (const value of ['//evil.example', '/\\evil.example', '/.//evil.example']) {
    const hostile = await passwordLogin(value);
    check(`password login next ${JSON.stringify(value)} stays on the site (#395)`, new URL(hostile.headers.get('location')).origin === PUBLIC_URL, hostile.headers.get('location'));
  }
  await keyStillWorks('flag unset');
}
for (const off of ['0', 'false', 'off', 'no', '']) {
  process.env.SQUAREUP_LOCAL_LOGIN_DISABLED = off;
  const res = await passwordLogin();
  check(`flag ${JSON.stringify(off)} leaves password login on`, res.status === 303 && !!setCookies(res).get(SESSION_COOKIE));
}
for (const on of ['1', 'true', 'TRUE', 'yes', 'ture']) {
  process.env.SQUAREUP_LOCAL_LOGIN_DISABLED = on;
  const before = db.statements.length;
  const res = await passwordLogin();
  check(`flag ${JSON.stringify(on)} refuses password login with no session`, !setCookies(res).get(SESSION_COOKIE) && res.headers.get('location') === `${PUBLIC_URL}/login?e=local_disabled`, res.headers.get('location'));
  check(`flag ${JSON.stringify(on)}: refused before the database`, db.statements.length === before);
  const asJson = await serve(localLogin.POST, request('/api/auth/login', {
    method: 'POST', body: JSON.stringify({ handle: 'matt', password: 'correct-horse-battery' }),
    headers: { 'content-type': 'application/json', accept: 'application/json' },
  }));
  check(`flag ${JSON.stringify(on)}: JSON caller gets 403 local_login_disabled`, asJson.status === 403 && (await asJson.json()).error.code === 'local_login_disabled', String(asJson.status));
}
process.env.SQUAREUP_LOCAL_LOGIN_DISABLED = '1';
await keyStillWorks('flag on');
check('flag on: a session already minted still reads', readSession(setCookies(await (async () => {
  delete process.env.SQUAREUP_LOCAL_LOGIN_DISABLED;
  const r = await passwordLogin();
  process.env.SQUAREUP_LOCAL_LOGIN_DISABLED = '1';
  return r;
})()).get(SESSION_COOKIE)?.value) === ACTORS[0].id);
{
  const out = await signIn();
  check('flag on: SSO still signs in', readSession(out.cookies.get(SESSION_COOKIE)?.value) === ACTORS[0].id);
}
setOidcEnv(false);
await keyStillWorks('flag on and OIDC unconfigured');
delete process.env.SQUAREUP_LOCAL_LOGIN_DISABLED;

await idp.stop();
if (failed) {
  console.info(`\noidc-check: ${failed} FAILED`);
  process.exit(1);
}
console.info('\noidc-check: all passed');
process.exit(0);
