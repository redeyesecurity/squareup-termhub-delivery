#!/usr/bin/env node
/**
 * Every API route handler goes through guard(), or is written down as an
 * exception (SQ-1515).
 *
 * `guard()` in src/lib/api.ts is the harness: quarantine, the strike detector,
 * the request id, the one-time-password lock and the unauthenticated throttle
 * all hang off it, and `json()` / `fail()` close the access log line. None of
 * that is a property of any one route, so nothing per route proves it. A new
 * handler that authenticates by hand, or answers with `NextResponse.json`
 * instead of `json()`, silently opts out of all of it and every other check
 * stays green.
 *
 * So this walks src/app/api/** /route.ts and, for every exported HTTP method:
 *
 *   1. the handler calls `guard(` in CODE (a comment that says "guard()" is
 *      not a call, and three unguarded routes say exactly that), or
 *   2. it is on EXCEPTIONS below with the reason it may not guard.
 *
 * A guarded handler must also not build its own response (`NextResponse` or
 * `new Response`), because that skips the access line `json()` writes. An
 * exception that has started guarding, or names a handler that no longer
 * exists, is stale and reds too: an allowlist that only grows stops being a
 * list of decisions.
 *
 * The allowlist is the point of the check. An exception nobody wrote down is
 * indistinguishable from a mistake.
 *
 *   node scripts/guard-coverage-check.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const API_DIR = join(ROOT, 'src', 'app', 'api');
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * Handlers that do not call guard(), keyed `<path under src/app/api>#<METHOD>`.
 * Each one says why it cannot. Adding a line here is a decision, so it goes in
 * the PR description too.
 */
export const EXCEPTIONS = {
  'auth/login/route.ts#POST':
    'Signing in is how a caller gets a credential; there is nothing to guard with yet.',
  'auth/logout/route.ts#POST':
    'Clears the session cookie; must work for a caller whose session is already invalid.',
  'auth/logout/route.ts#GET':
    'Alias of POST (`export const GET = POST`), same reason.',
  'auth/oidc/login/route.ts#GET':
    'Starts SSO sign-in (#394); the caller has no credential yet.',
  'auth/oidc/callback/route.ts#GET':
    'Finishes SSO sign-in (#394). Authenticated by the sealed transaction cookie, the state and the verified ID token.',
  'share/[token]/messages/route.ts#GET':
    'Public share view. The share token is the whole credential and is resolved by the route.',
  'v1/openapi.json/route.ts#GET':
    'The API description is served without a credential so a caller can learn how to authenticate.',
  'v1/health/route.ts#GET':
    'The cold-start probe (#44). It measures its own module graph, so importing @/lib/api for json() would pull in logger and db and time require(pg) on the cold path; it reaches no database and reports no state, and a keep-warm ping has no key to offer.',
  'v1/webhooks/github/route.ts#POST':
    'Forge delivery. Authenticated by HMAC signature in webhook-adapters, never by key or session.',
  'v1/webhooks/forgejo/route.ts#POST':
    'Forge delivery. Authenticated by HMAC signature in webhook-adapters, never by key or session.',
  'v1/webhooks/caver/route.ts#POST':
    'Caver/SLAM detection delivery. Authenticated by its own signature, carries no session credential.',
  'v1/exports/download/route.ts#GET':
    'One-time download link. The token in the URL is the credential and is spent on use.',
  'v1/chat/rooms/[room]/stream/route.ts#GET':
    'SSE. EventSource cannot set headers, so it authenticates by hand from the query and repeats the password lock.',
  'v1/issues/[key]/stream/route.ts#GET':
    'SSE. EventSource cannot set headers, so it authenticates by hand from the query and repeats the password lock.',
};

/**
 * The source with comments removed and string/template contents blanked, so a
 * `guard(` or `{` that only appears in prose or in a literal is not counted.
 * Lengths are preserved so offsets still line up with the original.
 */
export function codeOnly(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      const j = src.indexOf('\n', i);
      const end = j === -1 ? n : j;
      out += blank(src.slice(i, end));
      i = end;
    } else if (c === '/' && d === '*') {
      const j = src.indexOf('*/', i + 2);
      const end = j === -1 ? n : j + 2;
      out += blank(src.slice(i, end));
      i = end;
    } else if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') j++;
        j++;
      }
      out += c + blank(src.slice(i + 1, j)) + (j < n ? c : '');
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The text from `start` (an opening brace) to its matching close, inclusive. */
function braceBlock(code, start) {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}') {
      depth--;
      if (depth === 0) return code.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Every exported HTTP method in a route source, with the code of the function
 * that handles it. A form this cannot read is returned as `{ unreadable }`
 * rather than skipped, so a new export shape fails loudly instead of passing.
 */
export function handlers(src) {
  const code = codeOnly(src);
  const found = new Map();
  const fnBody = (name) => {
    const m = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(code);
    if (!m) return null;
    // Skip the parameter list's own braces (a destructured `{ params }`).
    let depth = 0;
    let i = m.index + m[0].length - 1;
    for (; i < code.length; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') { depth--; if (depth === 0) break; }
    }
    const bodyStart = code.indexOf('{', i);
    return bodyStart === -1 ? null : braceBlock(code, bodyStart);
  };
  for (const method of METHODS) {
    if (new RegExp(`export\\s+(?:async\\s+)?function\\s+${method}\\s*\\(`).test(code)) {
      found.set(method, { body: fnBody(method) });
      continue;
    }
    const alias = new RegExp(`export\\s+const\\s+${method}\\s*=\\s*([A-Za-z_$][\\w$]*)\\s*;`).exec(code);
    if (alias) {
      found.set(method, { body: fnBody(alias[1]), alias: alias[1] });
      continue;
    }
    // Any other way of exporting the name (`export const GET = async () =>`,
    // `export { h as GET }`) is a shape this check does not read yet.
    if (new RegExp(`export\\s+(?:const|let|var)\\s+${method}\\b|export\\s*\\{[^}]*\\b${method}\\b[^}]*\\}`).test(code)) {
      found.set(method, { unreadable: true });
    }
  }
  return found;
}

const callsGuard = (body) => /(^|[^\w$.])guard\s*\(/.test(body);
const buildsOwnResponse = (body) => /\bNextResponse\b|\bnew\s+Response\s*\(/.test(body);

/**
 * The verdicts for a set of `{ rel, src }` route files against an allowlist.
 * Pure, so the self-test below can run it on fixtures with no filesystem.
 */
export function verdicts(files, exceptions) {
  const problems = [];
  const seen = new Set();
  let guarded = 0;
  let excepted = 0;
  for (const { rel, src } of files) {
    const hs = handlers(src);
    if (hs.size === 0) problems.push(`${rel}: a route file that exports no HTTP method this check can read`);
    for (const [method, h] of hs) {
      const id = `${rel}#${method}`;
      seen.add(id);
      if (h.unreadable || h.body == null) {
        problems.push(`${id}: exported in a form this check cannot read; use \`export async function ${method}\``);
        continue;
      }
      const g = callsGuard(h.body);
      if (id in exceptions) {
        if (g) problems.push(`${id}: on the exception list but calls guard(); remove the exception`);
        else excepted++;
        continue;
      }
      if (!g) {
        problems.push(`${id}: does not call guard() and is not on EXCEPTIONS (scripts/guard-coverage-check.mjs)`);
        continue;
      }
      if (buildsOwnResponse(h.body)) {
        problems.push(`${id}: calls guard() but builds its own response; answer with json() or fail() so the access line is written`);
        continue;
      }
      guarded++;
    }
  }
  for (const id of Object.keys(exceptions)) {
    if (!seen.has(id)) problems.push(`${id}: on the exception list but no such handler exists; remove it`);
  }
  return { problems, guarded, excepted };
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name === 'route.ts') out.push(p);
  }
  return out;
}

// --- self-test: the check must be able to say no ---------------------------
// Each fixture is a way a route opts out that a naive grep would miss.
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const one = (src, exceptions = {}) => verdicts([{ rel: 'x/route.ts', src }], exceptions);

const GUARDED = `import { guard, isResponse, json } from '@/lib/api';
export async function GET(req: Request, { params }: { params: Promise<{ k: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  return json({ ok: true });
}`;
check('a guarded handler passes', one(GUARDED).problems.length === 0);
check('an unguarded handler is refused',
  one(`export async function GET(req: Request) { return json({}); }`).problems.length === 1);
check('guard() named only in a comment is not a call',
  one(`export async function GET(req: Request) {\n  // rather than through guard(), by hand\n  return json({});\n}`).problems.length === 1);
check('guard( inside a string is not a call',
  one(`export async function GET(req: Request) { return json({ m: 'guard(req)' }); }`).problems.length === 1);
check('a guard call in a sibling handler does not cover this one',
  one(`${GUARDED}\nexport async function POST(req: Request) { return json({}); }`).problems.length === 1);
check('a method (not a guard) call named *.guard( does not count',
  one(`export async function GET(req: Request) { x.guard(req); return json({}); }`).problems.length === 1);
check('a guarded handler answering with NextResponse is refused',
  one(`export async function GET(req: Request) { const c = await guard(req); return NextResponse.json({}); }`).problems.length === 1);
check('an aliased export is read through to its target',
  one(`export async function POST(req: Request) { return json({}); }\nexport const GET = POST;`,
    { 'x/route.ts#POST': 'r' }).problems.length === 1);
check('an arrow-function export is unreadable, not passed',
  one(`export const GET = async (req: Request) => json({});`).problems.length === 1);
check('an exception for a handler that now guards is stale',
  one(GUARDED, { 'x/route.ts#GET': 'r' }).problems.length === 1);
check('an exception for a handler that does not exist is stale',
  one(GUARDED, { 'x/route.ts#DELETE': 'r' }).problems.length === 1);
check('an excepted unguarded handler passes',
  one(`export async function POST(req: Request) { return x(req); }`, { 'x/route.ts#POST': 'r' }).problems.length === 0);
check('every exception carries a reason',
  Object.values(EXCEPTIONS).every((r) => typeof r === 'string' && r.trim().length > 20));

// --- the real tree ---------------------------------------------------------
const files = walk(API_DIR).map((p) => ({
  rel: relative(API_DIR, p).split(sep).join('/'),
  src: readFileSync(p, 'utf8'),
}));
const { problems, guarded, excepted } = verdicts(files, EXCEPTIONS);
check(`route files found under src/app/api (${files.length})`, files.length > 0);
for (const p of problems) check('route', false, p);
check(`every handler guarded or excepted (${guarded} guarded, ${excepted} excepted)`, problems.length === 0);

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nguard coverage ok');
