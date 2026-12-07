#!/usr/bin/env node
/**
 * Post-deploy smoke test. Asserts the shapes that actually broke before:
 * the login page renders, the API answers behind Cloudflare, an unauthenticated
 * page redirects rather than 500s, and the webhook receiver is reachable.
 * Exits non-zero so a bad deploy is loud.
 */
const base = (process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const BROWSER =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const checks = [
  { name: 'login page renders', path: '/login', headers: { 'User-Agent': BROWSER }, expect: [200] },
  { name: 'dashboard redirects when signed out', path: '/', headers: { 'User-Agent': BROWSER }, expect: [307, 302], redirect: 'manual' },
  { name: 'api answers a credentialed call', path: '/api/v1/me', headers: { Authorization: 'Bearer su_live_smoketest' }, expect: [401] },
  { name: 'openapi served to a credentialed call', path: '/api/v1/openapi.json', headers: { Authorization: 'Bearer su_live_smoketest' }, expect: [200] },
  { name: 'webhook receiver reachable', path: '/api/v1/webhooks/github', method: 'POST', headers: { 'X-GitHub-Event': 'ping', 'Content-Type': 'application/json' }, body: '{}', expect: [200, 401] },
  // SQ-484. The id is minted in middleware, so the way this breaks on the live
  // site is not a wrong value, it is no header at all: the edge never ran, and
  // every log record for a real request is anonymous while local development
  // looks perfect.
  { name: 'a response carries a request id', path: '/api/v1/openapi.json', headers: { Authorization: 'Bearer su_live_smoketest' }, expect: [200], header: 'x-request-id' },
  { name: 'unknown share link is a clean 404', path: '/api/share/not-a-real-token-at-all/messages', expect: [404] },
  { name: 'share link needs a real token', path: '/api/share/x/messages', expect: [404] },
];

let failed = 0;
for (const c of checks) {
  try {
    const res = await fetch(`${base}${c.path}`, {
      method: c.method ?? 'GET',
      headers: c.headers ?? {},
      body: c.body,
      redirect: c.redirect ?? 'follow',
    });
    const missingHeader = c.header && !res.headers.get(c.header);
    const good = c.expect.includes(res.status) && !missingHeader;
    const why = missingHeader ? `${res.status}, no ${c.header}` : String(res.status);
    console.log(`  ${good ? 'ok  ' : 'FAIL'}  ${c.name} (${why})`);
    if (!good) failed++;
  } catch (err) {
    console.log(`  FAIL  ${c.name} (${err.message})`);
    failed++;
  }
}
console.log(failed ? `\n${failed} smoke check(s) failed` : '\nsmoke checks passed');
process.exit(failed ? 1 : 0);
