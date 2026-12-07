#!/usr/bin/env node
/**
 * Nothing that takes `next` or `return_to` may send a browser off the site (#395).
 *
 * The login route is driven for real: its handler is the file Next serves, with
 * db.ts intact and only the pool beneath it swapped. The login page and `backTo`
 * cannot load under Node (JSX; a server-action module), so those two are pinned
 * by their source, and the scan at the end refuses the old test anywhere in src.
 *
 *   node --experimental-strip-types scripts/safe-next-check.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importSrc, installNextRouteHooks } from './lib/next-route-hooks.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
installNextRouteHooks(ROOT);

let failed = 0;
function check(name, ok, detail = '') {
  console.info(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` :: ${detail}` : ''}`);
  if (!ok) failed += 1;
}

const SITE = 'https://squareup.example.test';
Object.assign(process.env, {
  SQUAREUP_SESSION_SECRET: 'safe-next-check-only',
  SQUAREUP_PUBLIC_URL: SITE,
  SQUAREUP_DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused',
  SQUAREUP_LOG_SINK: 'none',
});

const { hashPassword, readSession } = await importSrc(ROOT, 'lib/auth.ts');
const { safeNext } = await importSrc(ROOT, 'lib/safe-next.ts');

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const PASSWORD_HASH = hashPassword('correct-horse-battery');
const query = async (text) => ({
  rows: /from squareup\.actors/.test(text) && /^\s*select/i.test(text)
    ? [{ id: ACTOR_ID, password_hash: PASSWORD_HASH, active: true }]
    : [],
});
globalThis.__squareupPool = { query, connect: async () => ({ query, release() {} }) };

const { POST } = await importSrc(ROOT, 'app/api/auth/login/route.ts');

function signIn(next) {
  const fields = { handle: 'matt', password: 'correct-horse-battery' };
  if (next !== undefined) fields.next = next;
  return POST(new Request(`${SITE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  }));
}

const HOSTILE = [
  '//evil.example', '///evil.example', '//evil.example/path', '/\\evil.example', '\\\\evil.example',
  '/\t/evil.example', '/\n/evil.example', '/\r/evil.example',
  'https://evil.example', 'javascript:alert(1)', 'evil.example',
  '/.//evil.example', '/x/..//evil.example', '/%0a/../..//evil.example',
];

for (const value of HOSTILE) {
  check(`safeNext ${JSON.stringify(value)} is refused`, safeNext(value) === '/', safeNext(value));
  const res = await signIn(value);
  const location = res.headers.get('location');
  check(`POST /api/auth/login next ${JSON.stringify(value)} stays on the site`,
    res.status === 303 && location === `${SITE}/`, `${res.status} ${location}`);
  check(`POST /api/auth/login next ${JSON.stringify(value)} still signs in`,
    readSession(/su_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1]) === ACTOR_ID);
}

check('safeNext returns the normalised path', safeNext('/a/../b') === '/b', safeNext('/a/../b'));
check('safeNext refuses a repeated query parameter', safeNext(['/a', '/b']) === '/');
check('safeNext refuses an absurdly long value', safeNext(`/${'a'.repeat(2000)}`) === '/');
check('safeNext gives the caller\'s fallback', safeNext('//evil.example', '/settings/users/x') === '/settings/users/x');
for (const good of ['/', '/p/SQ/board', '/p/SQ/board?x=1&y=%2F#z', '/settings/users/matt', '/t/SQ-1?q=a%5Cb']) {
  check(`safeNext keeps ${good}`, safeNext(good) === good, safeNext(good));
  const res = await signIn(good);
  check(`POST /api/auth/login honours ${good}`, res.headers.get('location') === `${SITE}${good}`, res.headers.get('location'));
}
check('POST /api/auth/login with no next goes home', (await signIn()).headers.get('location') === `${SITE}/`);

/* ---------------------------------------- what cannot be loaded here */

const page = readFileSync(join(ROOT, 'src/app/login/page.tsx'), 'utf8');
const actions = readFileSync(join(ROOT, 'src/app/actions.ts'), 'utf8');
check('/login redirects a signed-in caller through safeNext', page.includes('redirect(safeNext(next))'));
check('backTo goes through safeNext', actions.includes("return safeNext(str(form, 'return_to'), fallback);"));

function* sources(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (/\.tsx?$/.test(name)) yield path;
  }
}
// urls.ts prepends a slash to a path it is handed, and this helper is the test itself.
const ALLOWED = new Set(['src/lib/urls.ts', 'src/lib/safe-next.ts']);
const offenders = [...sources(join(ROOT, 'src'))]
  .map((path) => relative(ROOT, path).split('\\').join('/'))
  .filter((rel) => !ALLOWED.has(rel) && /\.startsWith\(['"]\/['"]\)/.test(readFileSync(join(ROOT, rel), 'utf8')));
check("no other file in src tests a target with startsWith('/')", offenders.length === 0, offenders.join(', '));

if (failed) {
  console.info(`\nsafe-next-check: ${failed} FAILED`);
  process.exit(1);
}
console.info('\nsafe-next-check: all passed');
process.exit(0);
