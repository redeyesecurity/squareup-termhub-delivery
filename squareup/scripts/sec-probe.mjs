#!/usr/bin/env node
/**
 * Regression checks for security findings, so a fix that gets refactored away
 * comes back red rather than silently.
 *
 * Each check names the issue it defends. A finding without a test is a finding
 * that will be reintroduced.
 *
 *   doppler run -p squareup -c prd -- node scripts/sec-probe.mjs [baseUrl]
 */
import { createHmac, randomBytes, scryptSync } from 'node:crypto';
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const http = makeFetch({ retryWrites: true });

const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const tag = randomBytes(3).toString('hex');
const adminHandle = `sec_admin_${tag}`;
const victimHandle = `sec_victim_${tag}`;
const telHandle = `sec_auth_tel_${tag}`;
const password = randomBytes(18).toString('base64url');

function hash(pw) {
  const salt = randomBytes(16);
  const dk = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
}

try {
  await db.query(
    `insert into squareup.actors (kind, handle, display_name, password_hash, is_admin, access)
     values ('human',$1,'Sec probe admin',$2,true,'full')`, [adminHandle, hash(password)]);
  await db.query(
    `insert into squareup.actors (kind, handle, display_name, access) values ('agent',$1,'Sec probe victim','full')`,
    [victimHandle]);

  const login = await http(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ handle: adminHandle, password }),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) { console.error('sec probe could not sign in'); process.exit(1); }

  console.log('\n  #10 admin-gated SQL injection via patch.active');
  // The payload that used to be interpolated raw into the SET clause. It has to
  // be REFUSED; being merely harmless is not the assertion, since a different
  // payload would then still land.
  const inject = await http(`${BASE}/api/v1/actors/${victimHandle}`, {
    method: 'PATCH',
    headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ active: "true then null else now() end, is_admin = true --" }),
  });
  check('a non-boolean `active` is refused, not interpolated', inject.status === 400, `(${inject.status})`);

  const { rows: [victim] } = await db.query(
    `select is_admin, active from squareup.actors where handle = $1`, [victimHandle]);
  check('the victim did not become an admin', victim.is_admin === false, `(is_admin ${victim.is_admin})`);

  const legit = await http(`${BASE}/api/v1/actors/${victimHandle}`, {
    method: 'PATCH',
    headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ active: false }),
  });
  check('a real boolean still works', legit.status === 200, `(${legit.status})`);

  console.log('\n  #9 webhook must not fail open');
  const unsigned = await http(`${BASE}/api/v1/webhooks/github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push' },
    body: JSON.stringify({ ref: 'refs/heads/main', head_commit: { message: `forged ${tag}` } }),
  });
  check('an unsigned delivery is refused', unsigned.status === 401 || unsigned.status === 503, `(${unsigned.status})`);

  const badSig = await http(`${BASE}/api/v1/webhooks/github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) },
    body: JSON.stringify({ ref: 'refs/heads/main' }),
  });
  check('a wrong signature is refused', badSig.status === 401 || badSig.status === 503, `(${badSig.status})`);

  const secret = process.env.SQUAREUP_GITHUB_WEBHOOK_SECRET;
  if (secret) {
    const payload = JSON.stringify({ zen: `signed ${tag}` });
    const sig = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
    const good = await http(`${BASE}/api/v1/webhooks/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'ping', 'X-Hub-Signature-256': sig },
      body: payload,
    });
    check('a correct signature is accepted', good.status === 200, `(${good.status})`);
  }

  console.log('\n  #15 a key must not be able to mint another key');
  // Mint one from the session (allowed), then try to use IT to mint (refused).
  const seed = await http(`${BASE}/api/v1/keys`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ name: `sec probe ${tag}`, scopes: ['read', 'write'] }),
  });
  const seedBody = await seed.json();
  check('an admin session can still mint', seed.status === 201, `(${seed.status})`);

  if (seedBody?.plaintext) {
    const chained = await http(`${BASE}/api/v1/keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${seedBody.plaintext}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `chained ${tag}`, scopes: ['read', 'write'] }),
    });
    check('a key cannot mint another key', chained.status === 403, `(${chained.status})`);

    // The same hole through the one-call agent registration.
    const viaAgent = await http(`${BASE}/api/v1/agents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${seedBody.plaintext}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: `sec${tag}`, with_key: true }),
    });
    check('nor by registering an agent with_key', viaAgent.status === 403, `(${viaAgent.status})`);
    // The refusal must happen before the insert. It once happened after, and the
    // cleanup at the bottom of this file quietly deleted the evidence.
    const { rows: [orphan] } = await db.query(
      `select count(*)::int as n from squareup.actors where handle like $1`, [`sec${tag}-%`]);
    check('a refused with_key registration creates no actor', orphan.n === 0, `(${orphan.n} orphan actor(s))`);

    const { rows: [chainedRows] } = await db.query(
      `select count(*)::int as n from squareup.api_keys where name like $1`, [`chained ${tag}%`]);
    check('no chained key reached the table', chainedRows.n === 0, `(${chainedRows.n})`);
  }

  console.log('\n  #19 the app role must not reach the CRM');
  const ident = await db.query(`select current_user`);
  check('the app connects as squareup_app, not the owner',
    ident.rows[0].current_user === 'squareup_app', `(${ident.rows[0].current_user})`);
  let crmDenied = false;
  try { await db.query(`select count(*) from public.bids`); }
  catch (e) { crmDenied = /permission denied/i.test(e.message); }
  check('the app role cannot read public.bids', crmDenied);
  const vis = await db.query(
    `select count(*)::int as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'`);
  check('the app role sees zero CRM tables', vis.rows[0].n === 0, `(${vis.rows[0].n})`);

  // Nothing FORGED should have reached the audit trail. The signed ping should,
  // and an earlier version of this check matched both because they shared a
  // marker, failing on the one delivery that was supposed to be recorded.
  const { rows: [planted] } = await db.query(
    `select count(*)::int as n from squareup.webhook_events where payload::text like $1`, [`%forged ${tag}%`]);
  check('no forged delivery reached the audit trail', planted.n === 0, `(${planted.n} rows)`);

  if (secret) {
    const { rows: [kept] } = await db.query(
      `select count(*)::int as n from squareup.webhook_events where payload::text like $1`, [`%signed ${tag}%`]);
    check('...but the signed one did', kept.n === 1, `(${kept.n} rows)`);
  }

  // ---- #50 / #52: a write that cannot do what was asked says so.
  {
    const ua = UA;
    const tag50 = randomBytes(3).toString('hex');
    const hdr = { cookie, 'Content-Type': 'application/json', 'User-Agent': ua };
    const typo = await http(`${BASE}/api/v1/chat/rooms/typo-${tag50}/messages`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ body: `sec probe ${tag50}` }),
    });
    const { rows: [made] } = await db.query(`select 1 from squareup.chat_rooms where key = $1`, [`typo-${tag50}`]);
    check('posting into a room that does not exist is a 404, not a new room', typo.status === 404 && !made,
      `(${typo.status}${made ? ', room was created' : ''})`);

    const { rows: [victim] } = await db.query(
      `select i.key from squareup.issues i join squareup.projects p on p.id = i.project_id where p.key = 'SQ' order by i.number limit 1`);
    const bogus = await http(`${BASE}/api/v1/issues/${victim.key}`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ totally_made_up_field: 'xyz' }),
    });
    const bogusBody = await bogus.json().catch(() => null);
    check('PATCH with an unknown field is a 400 that names it', bogus.status === 400 && bogusBody?.error?.code === 'unknown_field'
      && (bogusBody?.error?.unknown ?? []).includes('totally_made_up_field'), `(${bogus.status} ${bogusBody?.error?.code ?? ''})`);
    const byId = await http(`${BASE}/api/v1/issues/${victim.key}`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ status_id: '00000000-0000-0000-0000-000000000000' }),
    });
    const byIdBody = await byId.json().catch(() => null);
    check('PATCH with status_id is refused with the hint to use status', byId.status === 400 && /`status`/.test(byIdBody?.error?.hint ?? ''),
      `(${byId.status})`);

    // #52 covers the generic case; SQ-130 is the specific one, a real column
    // (`external_ref`, visible on GET) that PATCH cannot write, which used to
    // come back 200 and unchanged, indistinguishable from a successful write.
    const { rows: [beforeExtRef] } = await db.query(`select external_ref from squareup.issues where key = $1`, [victim.key]);
    const extRef = await http(`${BASE}/api/v1/issues/${victim.key}`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ external_ref: `sec-probe-${tag50}` }),
    });
    const extRefBody = await extRef.json().catch(() => null);
    check('PATCH with external_ref is refused, not silently dropped', extRef.status === 400
      && extRefBody?.error?.code === 'unknown_field' && /read-only/.test(extRefBody?.error?.hint ?? ''),
      `(${extRef.status} ${extRefBody?.error?.code ?? ''})`);
    const { rows: [afterExtRef] } = await db.query(`select external_ref from squareup.issues where key = $1`, [victim.key]);
    check('...and the column stayed untouched', afterExtRef.external_ref === beforeExtRef.external_ref,
      `(${JSON.stringify(beforeExtRef.external_ref)} -> ${JSON.stringify(afterExtRef.external_ref)})`);
  }

  console.log('\n  SQ-488 every auth outcome is logged, not just failures');
  {
    const { rows: [telActor] } = await db.query(
      `insert into squareup.actors (kind, handle, display_name, password_hash, access)
       values ('human',$1,'Sec probe auth telemetry',$2,'full') returning id`,
      [telHandle, hash(password)]);

    const goodLogin = await http(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ handle: telHandle, password }),
    });
    check('a correct password still signs in', goodLogin.status === 200, `(${goodLogin.status})`);

    const { rows: [succeeded] } = await db.query(
      `select actor_id from squareup.events where kind = 'auth.succeeded' and to_value = $1 order by id desc limit 1`,
      [telHandle]);
    check('a successful sign-in writes an auth.succeeded event', succeeded?.actor_id === telActor.id,
      succeeded ? `(actor_id ${succeeded.actor_id})` : '(no row)');

    const badLogin = await http(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ handle: telHandle, password: 'definitely-wrong' }),
    });
    check('a wrong password is refused', badLogin.status === 401, `(${badLogin.status})`);

    const { rows: [failedEvt] } = await db.query(
      `select actor_id from squareup.events where kind = 'auth.failed' and to_value = $1 order by id desc limit 1`,
      [telHandle]);
    check('a failed sign-in writes an auth.failed event naming the actor', failedEvt?.actor_id === telActor.id,
      failedEvt ? '' : '(no row)');

    // MAX_PER_IDENTIFIER is 6 within the throttle window; the bad login above
    // already counts as one.
    let throttledStatus = 0;
    for (let i = 0; i < 6; i++) {
      const r = await http(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ handle: telHandle, password: 'still-wrong' }),
      });
      throttledStatus = r.status;
      if (r.status === 429) break;
    }
    check('repeated failures eventually throttle', throttledStatus === 429, `(${throttledStatus})`);

    const { rows: [throttledEvt] } = await db.query(
      `select 1 from squareup.events where kind = 'auth.throttled' and to_value = $1 limit 1`, [telHandle]);
    check('a throttled sign-in writes an auth.throttled event', !!throttledEvt);
  }
} finally {
  await db.query(`delete from squareup.webhook_events where payload::text like $1`, [`%${tag}%`]);
  await db.query(`delete from squareup.api_keys where name like $1 or name like $2`, [`sec probe ${tag}%`, `chained ${tag}%`]);
  await db.query(`delete from squareup.actors where handle like $1`, [`sec${tag}-%`]);
  await db.query(`delete from squareup.events where to_value = $1`, [telHandle]);
  await db.query(`delete from squareup.login_attempts where lower(identifier) = lower($1)`, [telHandle]);
  await db.query(`delete from squareup.actors where handle in ($1,$2,$3)`, [adminHandle, victimHandle, telHandle]);
  await db.end();
}

http.report();
console.log(failures ? `\n${failures} security regression(s) FAILED` : '\nsecurity regressions hold');
process.exit(failures ? 1 : 0);
