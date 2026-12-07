#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
/**
 * The refusal must be OURS (SQ-16).
 *
 * The schema allows 5 MB, but Netlify hands a function its body base64-encoded
 * against a 6 MB payload limit, so a binary upload dies AT THE PLATFORM from
 * ~4.3 MiB: empty body, no JSON, the app's friendly message never renders.
 * Measured on prod 2026-08-29: 4.0 MiB arrived, 4.5 MiB was cut. The cap is
 * therefore 4 MiB, below the ceiling, and this probe pins the property that
 * matters: every answer a client can provoke inside the deliverable range is
 * SquareUP's JSON, and an over-cap upload that still fits through the host is
 * refused by US, fast, with the limit in the body.
 *
 *   doppler run -p squareup -c prd -- node scripts/attachment-probe.mjs [baseUrl]
 */
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const TAG = randomBytes(3).toString('hex');
const TITLE = `attachment probe ${TAG}`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const http = makeFetch();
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
const H = { Authorization: `Bearer ${plaintext}`, 'User-Agent': UA };

const upload = async (bytes, name) => {
  const fd = new FormData();
  fd.set('file', new File([new Uint8Array(bytes)], name, { type: 'application/octet-stream' }));
  const r = await http(`${BASE}/api/v1/issues/${ISSUE}/attachments`, { method: 'POST', headers: H, body: fd });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* platform answer */ }
  return { status: r.status, ours: j !== null, code: j?.error?.code ?? (j?.attachment ? 'attached' : null), limit: j?.error?.limit_bytes };
};

let ISSUE = null;
try {
  await db.query(`delete from squareup.attachments where issue_id in (select id from squareup.issues where title like 'attachment probe %' and created_at < now() - interval '1 hour')`);
  await db.query(`delete from squareup.events where issue_id in (select id from squareup.issues where title like 'attachment probe %' and created_at < now() - interval '1 hour')`);
  await db.query(`delete from squareup.issues where title like 'attachment probe %' and created_at < now() - interval '1 hour'`);

  const mk = await http(`${BASE}/api/v1/issues`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'SQ', title: TITLE, body_markdown: '' }) });
  const mj = await mk.json();
  ISSUE = mj.issue?.key;
  check('the probe has an issue of its own', mk.status === 201 && Boolean(ISSUE), `(${mk.status} ${ISSUE ?? ''})`);
  if (!ISSUE) throw new Error('no issue');

  // 1. The advertised limit is on GET, so a client can learn it before posting.
  const g = await http(`${BASE}/api/v1/issues/${ISSUE}/attachments`, { headers: H });
  const gj = await g.json();
  check('GET advertises limit_bytes', gj.limit_bytes === 4 * 1024 * 1024, `(${gj.limit_bytes})`);

  // 2. A small file lands.
  const small = await upload(1024, 'small.bin');
  check('1 KiB attaches', small.status === 201 && small.code === 'attached', `(${small.status})`);

  // 3. Over the cap but under the platform ceiling: OUR refusal, with the limit.
  const over = await upload(Math.floor(4.2 * 1024 * 1024), 'over.bin');
  check('4.2 MiB is refused by SquareUP, not the platform', over.status === 413 && over.ours, `(${over.status} ours=${over.ours})`);
  check('the refusal names the code and the limit', over.code === 'attachment_too_large' && over.limit === 4 * 1024 * 1024, `(${over.code} ${over.limit})`);

  // 4. The refusal wrote nothing.
  const after = await http(`${BASE}/api/v1/issues/${ISSUE}/attachments`, { headers: H });
  const aj = await after.json();
  check('a refused upload stored nothing', (aj.attachments ?? []).length === 1, `(${(aj.attachments ?? []).length} stored)`);
} finally {
  await db.query(`delete from squareup.attachments where issue_id in (select id from squareup.issues where title like $1)`, [`${TITLE}%`]);
  await db.query(`delete from squareup.events where issue_id in (select id from squareup.issues where title like $1)`, [`${TITLE}%`]);
  await db.query(`delete from squareup.issues where title like $1`, [`${TITLE}%`]);
  if (keyRow?.id) await db.query(`update squareup.api_keys set revoked_at = now() where id = $1`, [keyRow.id]);
  await db.end();
  console.log(`  cleaned up ${TITLE}`);
}

http.report();
console.log(failures ? `\nattachment-probe: FAILED (${failures})` : '\nattachment-probe: OK');
process.exit(failures ? 1 : 0);
