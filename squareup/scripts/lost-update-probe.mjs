#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
/**
 * Prove that a concurrent edit to one issue can no longer be lost silently, and
 * prove it THROUGH THE EDGE, which is where the first version of this check
 * died (SQ-306): the host's CDN owns conditional headers, so `If-Match` never
 * reached the route and the 409 existed only in the code.
 *
 * The defect this exists for, reproduced on the live API before the fix:
 *
 *   BEFORE  body_markdown = ''
 *   client A saw: AAA written by client A     <- 200
 *   client B saw: BBB written by client B     <- 200
 *   AFTER   body_markdown = 'AAA written by client A'
 *
 * Both writers got 200 and each saw ITS OWN value echoed back, so B held
 * positive confirmation of a write that did not survive. Row locking cannot
 * catch this: `updateIssue` takes `for update`, which serialises writes WITHIN
 * a request, while a lost update happens ACROSS two read-modify-write cycles.
 *
 *   with expected_version   the second writer is REFUSED with 409, nothing written
 *   with X-If-Match         same
 *   with If-Match           reported, not asserted: it depends on the edge
 *   without any             last-writer-wins still happens, deliberately (SQ-234)
 *
 *   doppler run -p squareup -c prd -- node scripts/lost-update-probe.mjs [baseUrl]
 *
 * Signs in as matt, mints a temporary key, works on an issue of its own in SQ
 * and deletes it at the end (the rows, via the database, like name-race).
 */
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';
import { createProbeProject, dropProbeProject, sweepStaleProbeProjects } from './lib/probe-project.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const TAG = randomBytes(3).toString('hex');
const TITLE = `lost-update probe ${TAG}`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const http = makeFetch();
let probe = null;
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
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
const H = { Authorization: `Bearer ${plaintext}`, 'Content-Type': 'application/json', 'User-Agent': UA };

let ISSUE = null;
const get = async () => {
  const r = await http(`${BASE}/api/v1/issues/${ISSUE}`, { headers: H });
  const j = await r.json();
  return { issue: j.issue, etag: r.headers.get('etag'), xver: r.headers.get('x-issue-version') };
};
// carrier: {body: n} | {x: n} | {ifMatch: n} | {} for none
const patch = async (payload, carrier = {}) => {
  const headers = { ...H };
  if (carrier.x !== undefined) headers['X-If-Match'] = String(carrier.x);
  if (carrier.ifMatch !== undefined) headers['If-Match'] = String(carrier.ifMatch);
  const body = carrier.body !== undefined ? { ...payload, expected_version: carrier.body } : payload;
  const r = await http(`${BASE}/api/v1/issues/${ISSUE}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch { /* a 5xx may not be JSON */ }
  return { status: r.status, body: j, xver: r.headers.get('x-issue-version') };
};

try {
  // A cancelled run never reaches its finally; sweep older litter of this shape first.
  await db.query(`delete from squareup.events where issue_id in (select id from squareup.issues where title like 'lost-update probe %' and created_at < now() - interval '1 hour')`);
  await db.query(`delete from squareup.issues where title like 'lost-update probe %' and created_at < now() - interval '1 hour'`);

  // SQ-804. This filed into SQ, so every deploy and every preview allocated a
  // real SQ number and hard-deleted it. Its own throwaway project is the same
  // code path without spending a number anyone will look for.
  const swept = await sweepStaleProbeProjects(db);
  if (swept.projects || swept.rooms) console.log(`  swept ${swept.projects} stale probe project(s), ${swept.rooms} room(s)`);
  probe = await createProbeProject(db, TAG, { name: 'Lost-update probe' });
  // matt is who both of these sign in as, and a probe project starts with no
  // members, so the capability check would refuse the create. The membership
  // goes away with the project.
  await db.query(
    `insert into squareup.project_members (project_id, actor_id, project_role)
     select $1, id, 'owner' from squareup.actors where lower(handle) = 'matt'`,
    [probe.projectId]);

  const created = await http(`${BASE}/api/v1/issues`, { method: 'POST', headers: H, body: JSON.stringify({ project: probe.projectKey, title: TITLE, body_markdown: '' }) });
  const cj = await created.json();
  ISSUE = cj.issue?.key;
  check('the probe has an issue of its own', created.status === 201 && Boolean(ISSUE), `(${created.status} ${ISSUE ?? ''})`);
  if (!ISSUE) throw new Error('no issue');

  // 1. GET carries the version in the body and in a header the edge leaves alone.
  const first = await get();
  check('GET returns issue.version', Number.isInteger(first.issue.version), `version=${first.issue.version}`);
  check('GET sets X-Issue-Version to match', first.xver === String(first.issue.version), `x-issue-version=${first.xver} etag=${first.etag}`);

  // 2. The current version writes, and the version moves by exactly one.
  const okWrite = await patch({ body_markdown: `probe ${Date.now()}` }, { body: first.issue.version });
  check('PATCH with expected_version = current succeeds', okWrite.status === 200, `status=${okWrite.status}`);
  check('the version advances by exactly one', okWrite.body?.issue?.version === first.issue.version + 1,
    `${first.issue.version} -> ${okWrite.body?.issue?.version}`);
  const v2 = okWrite.body?.issue?.version;

  // 3. THE POINT, through the edge. Replay the version we already spent.
  const stale = await patch({ body_markdown: 'this must not land' }, { body: first.issue.version });
  check('a stale expected_version is refused with 409', stale.status === 409, `status=${stale.status}`);
  // fail() nests the error as {error: {code, message}}; read either shape.
  const errOf = (b) => (typeof b?.error === 'string' ? { code: b.error, message: b.message } : (b?.error ?? {}));
  const refusal = errOf(stale.body);
  check('the refusal is version_conflict', refusal.code === 'version_conflict', JSON.stringify(refusal.code ?? null));
  check('the refusal names the version it expected',
    typeof refusal.message === 'string' && refusal.message.includes(String(first.issue.version)),
    refusal.message?.slice(0, 90) ?? '');
  const staleX = await patch({ body_markdown: 'this must not land either' }, { x: first.issue.version });
  check('a stale X-If-Match header is refused with 409', staleX.status === 409, `status=${staleX.status}`);

  // 4. Refused means NOTHING WAS WRITTEN.
  const afterStale = await get();
  check('a refused PATCH wrote nothing',
    !String(afterStale.issue.body_markdown).startsWith('this must not land') && afterStale.issue.version === v2,
    `version=${afterStale.issue.version}`);

  // 5. A malformed or self-contradicting precondition is refused, not ignored.
  const bad = await patch({ body_markdown: 'nope' }, { body: 'not-a-number' });
  check('a malformed expected_version is a 400', bad.status === 400, `status=${bad.status}`);
  const split = await patch({ body_markdown: 'nope' }, { body: v2, x: v2 + 7 });
  check('two carriers that disagree are a 400', split.status === 400, `status=${split.status}`);

  // 6. The transition door honours the same precondition.
  const moved = await http(`${BASE}/api/v1/issues/${ISSUE}/transition`, { method: 'POST', headers: H,
    body: JSON.stringify({ status: 'In Progress', expected_version: first.issue.version }) });
  check('a stale expected_version on /transition is refused with 409', moved.status === 409, `status=${moved.status}`);

  // 7. Reported, not asserted: does the standard header reach the app today?
  const std = await patch({ body_markdown: 'standard header' }, { ifMatch: first.issue.version });
  console.log(`  (If-Match through this host: ${std.status === 409 ? 'reaches the app' : `does not reach the app (${std.status}); that is why expected_version exists`})`);

  // 8. The documented compatibility promise: no precondition is still
  //    last-writer-wins, asserted so that whoever flips it under SQ-234 gets a
  //    red test naming the behaviour they are removing, rather than silence.
  const none = await patch({ body_markdown: `no-precondition ${Date.now()}` });
  check('PATCH without a precondition still succeeds (SQ-234 will change this)', none.status === 200, `status=${none.status}`);
} finally {
  // Issues, events and the room go with the project by cascade.
  if (probe) await dropProbeProject(db, probe);
  await db.query(`delete from squareup.events where issue_id in (select id from squareup.issues where title like $1)`, [`${TITLE}%`]);
  await db.query(`delete from squareup.issues where title like $1`, [`${TITLE}%`]);
  if (keyRow?.id) await db.query(`update squareup.api_keys set revoked_at = now() where id = $1`, [keyRow.id]);
  await db.end();
  console.log(`  cleaned up ${TITLE}`);
}

http.report();
console.log(failures ? `\nlost-update-probe: FAILED (${failures})` : '\nlost-update-probe: OK');
process.exit(failures ? 1 : 0);
