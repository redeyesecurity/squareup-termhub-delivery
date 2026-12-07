#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
/**
 * A code link is attachable, describable and removable (SQ-439).
 *
 * `POST /issues/{key}/code-links` with `{"kind": "pull_request"}` answered 500
 * with a zero-length body. `pull_request` is the obvious spelling of `pr`, the
 * OpenAPI document described no request body for the path, so there was nothing
 * to read it off, and an empty 500 reads as a broken server rather than as bad
 * input. That combination is why this is a probe and not only a unit check: the
 * defect was in what a caller could LEARN, and every part of that is observable
 * only from outside.
 *
 * It also pins the other half: there was no DELETE, so a link attached by
 * mistake was permanent through the API. The reporter of SQ-439 left two probe
 * links on a ticket they did not hold and could not clean them up, which is why
 * this probe works on an issue of its own and tidies up through the endpoint it
 * is testing.
 *
 *   doppler run -p squareup -c prd -- node scripts/code-links-probe.mjs [baseUrl]
 */
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const TAG = randomBytes(3).toString('hex');
const TITLE = `code-link probe ${TAG}`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Its own throwaway issue, so a retried write duplicates nothing anybody reads.
const http = makeFetch({ retryWrites: true });
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// The deploy swap races this probe (#164): for a short window a route can
// serve the app shell instead of the API, and `Unexpected token '<'` sends the
// reader hunting for a JSON bug that does not exist. A non-JSON answer during
// that window is "not ready yet", not a failure — retry, say what actually
// came back, and red the run only if the route never starts serving JSON.
//
// A Cloudflare 403 HTML challenge is not that window (#169). Unauthenticated
// GETs to this host get "Just a moment..."; the same URL with the probe's
// Bearer returns JSON immediately. Retrying a 403 as "not ready" burned 30s
// and reded every deploy after the site was already live.
const jsonWhenReady = async (url, { tries = 10, delayMs = 3000, headers } = {}) => {
  let last = 'no response';
  for (let i = 1; i <= tries; i++) {
    const res = await http(url, headers ? { headers } : {});
    const type = res.headers.get('content-type') ?? '';
    if (res.ok && type.includes('application/json')) return res.json();
    last = `${res.status} ${type || 'no content-type'}`;
    if (res.status === 403 && type.includes('text/html')) {
      throw new Error(`${url} got Cloudflare 403 HTML (${last}); send Authorization, this is not a deploy-swap`);
    }
    console.log(`  ...   ${url} is not serving JSON yet (${last}), retry ${i}/${tries}`);
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`${url} never served JSON in ${tries} tries over ${(tries * delayMs) / 1000}s; last answer was ${last}`);
};

const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
  body: JSON.stringify({ handle: 'matt', password: process.env.SQUAREUP_MATT_PASSWORD }),
});
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
if (!cookie) { console.error('could not sign in'); process.exit(1); }
const keyRes = await fetch(`${BASE}/api/v1/keys`, {
  method: 'POST',
  headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
  body: JSON.stringify({ name: `${TITLE} (temporary)`, scopes: ['read', 'write'] }),
});
const { key: keyRow, plaintext } = await keyRes.json();
const H = { Authorization: `Bearer ${plaintext}`, 'User-Agent': UA };
const JSON_H = { ...H, 'Content-Type': 'application/json' };

/** Post a link and report what a client can actually see: status, and whether the body is ours. */
const attach = async (payload) => {
  const r = await http(`${BASE}/api/v1/issues/${ISSUE}/code-links`, { method: 'POST', headers: JSON_H, body: JSON.stringify(payload) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* an empty 500 is exactly what this is looking for */ }
  return { status: r.status, bytes: text.length, code: j?.error?.code ?? null, message: j?.error?.message ?? '', link: j?.code_link ?? null };
};
const list = async () => (await (await http(`${BASE}/api/v1/issues/${ISSUE}/code-links`, { headers: H })).json()).code_links ?? [];

let ISSUE = null;
try {
  await db.query(`delete from squareup.issues where title like 'code-link probe %' and created_at < now() - interval '1 hour'`);

  const mk = await http(`${BASE}/api/v1/issues`, { method: 'POST', headers: JSON_H, body: JSON.stringify({ project: 'SQ', title: TITLE, body_markdown: '' }) });
  ISSUE = (await mk.json()).issue?.key;
  check('the probe has an issue of its own', mk.status === 201 && Boolean(ISSUE), `(${mk.status} ${ISSUE ?? ''})`);
  if (!ISSUE) throw new Error('no issue');

  // 1. The three payloads that worked before still work, so the refusal below
  //    is narrow and not the validation swallowing ordinary requests.
  const plain = await attach({ url: 'https://example.invalid/probe-plain' });
  check('`url` alone attaches', plain.status === 201, `(${plain.status})`);
  const titled = await attach({ url: 'https://example.invalid/probe-title', title: 'probe' });
  check('`url` + `title` attaches', titled.status === 201, `(${titled.status})`);
  const kinded = await attach({ url: 'https://github.com/org/repo/pull/812', kind: 'pr' });
  check('a `kind` inside the set attaches', kinded.status === 201 && kinded.link?.kind === 'pr', `(${kinded.status} ${kinded.link?.kind})`);
  check('the URL still drives the inference', kinded.link?.provider === 'github' && kinded.link?.external_ref === 'org/repo#812',
    `(${kinded.link?.provider} ${kinded.link?.external_ref})`);

  // 2. The reproduction from the ticket. The status matters, but so does the
  //    body: a 400 that says nothing leaves the caller guessing the same way.
  const bad = await attach({ url: 'https://example.invalid/probe-kind', kind: 'pull_request' });
  check('an out-of-range `kind` is a 400, not a 500', bad.status === 400, `(${bad.status})`);
  check('the refusal has a body', bad.bytes > 0 && bad.code === 'invalid_enum', `(${bad.bytes} bytes, ${bad.code})`);
  check('the refusal names the allowed values', bad.message.includes('pr') && bad.message.includes('commit') && bad.message.includes('branch'),
    JSON.stringify(bad.message));
  const badState = await attach({ url: 'https://example.invalid/probe-state', state: 'draft' });
  check('an out-of-range `state` is refused the same way', badState.status === 400 && badState.code === 'invalid_enum', `(${badState.status} ${badState.code})`);

  // 3. A refusal writes nothing: three links attached above, and neither
  //    refused URL is among them.
  const after = await list();
  check('a refused attach stored nothing', after.length === 3 && !after.some((l) => l.url.endsWith('probe-kind') || l.url.endsWith('probe-state')),
    `(${after.length} links)`);

  // 4. The document an agent reads before guessing. This is half the defect:
  //    with no request body described, `pull_request` is a reasonable guess.
  const spec = await jsonWhenReady(`${BASE}/api/v1/openapi.json`, { headers: H });
  const post = spec.paths?.['/issues/{key}/code-links']?.post;
  const schemaName = post?.requestBody?.content?.['application/json']?.schema?.$ref?.split('/').pop();
  const schema = schemaName ? spec.components?.schemas?.[schemaName] : null;
  check('the POST body is documented', Boolean(schema), `(${schemaName ?? 'no requestBody'})`);
  check('the document names the allowed `kind` values', (schema?.properties?.kind?.enum ?? []).includes('pr'),
    JSON.stringify(schema?.properties?.kind?.enum ?? null));
  check('DELETE is in the document', Boolean(spec.paths?.['/issues/{key}/code-links/{id}']?.delete));

  // 5. The link can be taken back off, which is what nobody could do before.
  const victim = after.find((l) => l.url.endsWith('probe-title'));
  const del = await http(`${BASE}/api/v1/issues/${ISSUE}/code-links/${victim.id}`, { method: 'DELETE', headers: H });
  check('a code link can be detached', del.status === 200, `(${del.status})`);
  const left = await list();
  check('and it is gone from the list', left.length === 2 && !left.some((l) => l.id === victim.id), `(${left.length} left)`);

  const again = await http(`${BASE}/api/v1/issues/${ISSUE}/code-links/${victim.id}`, { method: 'DELETE', headers: H });
  check('deleting it twice is a 404, not a 500', again.status === 404, `(${again.status})`);
  // A non-uuid on a uuid column is the same raw pg error one column over.
  const junk = await http(`${BASE}/api/v1/issues/${ISSUE}/code-links/not-a-uuid`, { method: 'DELETE', headers: H });
  check('a malformed id is a 400, not a 500', junk.status === 400, `(${junk.status})`);

  // 6. The key in the path is load-bearing, not decoration: a real link id
  //    reached through the wrong issue is a 404, and it must be the link that
  //    is missing rather than the issue, or this proves nothing.
  const other = await http(`${BASE}/api/v1/issues`, { method: 'POST', headers: JSON_H, body: JSON.stringify({ project: 'SQ', title: `${TITLE} (bystander)`, body_markdown: '' }) });
  const OTHER = (await other.json()).issue?.key;
  const wrong = await http(`${BASE}/api/v1/issues/${OTHER}/code-links/${kinded.link.id}`, { method: 'DELETE', headers: H });
  const wrongBody = await wrong.json();
  check('a link on another issue is not deletable through this key',
    wrong.status === 404 && wrongBody.error?.code === 'code_link_not_found', `(${wrong.status} ${wrongBody.error?.code})`);
  check('and the link it refused to touch is still there', (await list()).length === 2, `(${(await list()).length})`);
} finally {
  await db.query(`delete from squareup.issues where title like $1`, [`${TITLE}%`]);
  if (keyRow?.id) await db.query(`update squareup.api_keys set revoked_at = now() where id = $1`, [keyRow.id]);
  await db.end();
  console.log(`  cleaned up ${TITLE}`);
}

http.report();
console.log(failures ? `\ncode-links-probe: FAILED (${failures})` : '\ncode-links-probe: OK');
process.exit(failures ? 1 : 0);
