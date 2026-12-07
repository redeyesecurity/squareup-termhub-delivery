#!/usr/bin/env node
/**
 * Walk the role matrix on a live instance.
 *
 * One throwaway account per role, each granted that role on a project the run
 * created for itself,
 * each asked to do every capability. The assertion is the matrix itself: a
 * contributor must not do a maintainer thing, a maintainer must not do an owner
 * thing, and every role must be able to do its own.
 *
 * Written this way because the previous access bug was a rule enforced in one
 * place and forgotten in another, and no amount of reading the diff found it.
 *
 *   doppler run -p squareup -c prd -- node scripts/rbac-probe.mjs [baseUrl]
 */
import { randomBytes, scryptSync } from 'node:crypto';
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';
import { createProbeProject, dropProbeProject, sweepStaleProbeProjects } from './lib/probe-project.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ROLES = ['viewer', 'contributor', 'maintainer', 'owner'];

// What each role must be ABLE to do. Anything not listed it must be refused.
const EXPECTED = {
  viewer: ['read'],
  contributor: ['read', 'comment', 'claim', 'create'],
  maintainer: ['read', 'comment', 'claim', 'create', 'editAny', 'manageSprints'],
  owner: ['read', 'comment', 'claim', 'create', 'editAny', 'manageSprints', 'grantRole', 'settings'],
};

const http = makeFetch({ retryWrites: true });

const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const tag = randomBytes(3).toString('hex');
const made = [];
let probe = null;

function hash(pw) {
  const salt = randomBytes(16);
  const dk = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
}

try {
  // A cancelled run (concurrency cancel-in-progress) never reaches its finally,
  // so its rows outlive it. Anything of the probe's shape older than an hour
  // is a previous run's litter and is swept here, before this run's own rows
  // exist, so the count below stays about this run.
  await db.query(`delete from squareup.chat_messages where issue_id in
                    (select id from squareup.issues where title like 'rbac probe %' and created_at < now() - interval '1 hour')`);
  await db.query(`delete from squareup.events where issue_id in
                    (select id from squareup.issues where title like 'rbac probe %' and created_at < now() - interval '1 hour')`);
  await db.query(`delete from squareup.comments where body_markdown like 'rbac probe %' and created_at < now() - interval '1 hour'`);
  await db.query(`delete from squareup.issues where title like 'rbac probe %' and created_at < now() - interval '1 hour'`);
  await db.query(`delete from squareup.sprints where name like 'rbac probe %' and created_at < now() - interval '1 hour'`);
  await db.query(`delete from squareup.api_keys k using squareup.actors a
                   where k.actor_id = a.id and a.handle like 'rbac\\_%' and a.created_at < now() - interval '1 hour'`);
  await db.query(`delete from squareup.project_members m using squareup.actors a
                   where m.actor_id = a.id and a.handle like 'rbac\\_%' and a.created_at < now() - interval '1 hour'`);
  await db.query(`delete from squareup.actors where handle like 'rbac\\_%' and created_at < now() - interval '1 hour'`);
  // SQ-804. This ran against the real SQ project: every role grant, every
  // sprint, every created issue and the victim row below were real rows on the
  // board, made and destroyed on every deploy and every preview. The matrix is
  // a property of the code, not of any particular project, so the run gets a
  // project of its own and the same code path with nothing real in it.
  const swept = await sweepStaleProbeProjects(db);
  if (swept.projects || swept.rooms) console.log(`  swept ${swept.projects} stale probe project(s), ${swept.rooms} room(s)`);
  probe = await createProbeProject(db, tag, { name: 'RBAC probe' });
  // The probe's own issue, never a live one: a probe human commenting on an
  // issue an agent holds echoed 'rbac probe' into #main as if a person had
  // spoken (#66). It now lives in the probe project and dies with it.
  // The number comes from the project counter, the same way createIssue,
  // archiveRoom and the seeder all take it. This used to allocate from
  // `max(number) + 1` and leave the counter alone, which left the counter
  // pointing at a number that now existed; the next create through the API then
  // collided on `issues_project_number_key` and returned 500. That took issue
  // creation down for contributor, maintainer and owner on production, on every
  // deploy this probe ran (SQ-811, and the hazard SQ-806 named).
  const { rows: [alloc] } = await db.query(
    `update squareup.projects set next_number = next_number + 1
      where id = $1 returning next_number - 1 as n`, [probe.projectId]);
  const { rows: [victim] } = await db.query(
    `insert into squareup.issues (project_id, number, key, title, status_id)
     values ($1, $2, $3, $4,
            (select id from squareup.statuses where project_id = $1 and category = 'todo' limit 1))
     returning key`, [probe.projectId, alloc.n, `${probe.projectKey}-${alloc.n}`, `rbac probe victim ${tag}`]);

  // The target of the grantRole attempt. A member already in the project
  // would make the grant a no-op that still returns 2xx, so this one is
  // deliberately not a member of anything.
  const grantee = `rbac_grantee_${tag}`;
  await db.query(
    `insert into squareup.actors (kind, handle, display_name, password_hash, access)
     values ('human',$1,$2,$3,'scoped')`, [grantee, `RBAC grantee`, hash(randomBytes(18).toString('base64url'))]);
  made.push(grantee);

  for (const role of ROLES) {
    const handle = `rbac_${role}_${tag}`;
    const password = randomBytes(18).toString('base64url');
    const { rows: [a] } = await db.query(
      `insert into squareup.actors (kind, handle, display_name, password_hash, access)
       values ('human',$1,$2,$3,'scoped') returning id`, [handle, `RBAC ${role}`, hash(password)]);
    await db.query(
      `insert into squareup.project_members (project_id, actor_id, project_role) values ($1,$2,$3::squareup.project_role)`,
      [probe.projectId, a.id, role]);
    made.push(handle);

    const login = await http(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ handle, password }),
    });
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    if (!cookie) { check(`${role}: can sign in`, false, `(${login.status})`); continue; }

    const unanswered = [];
    const call = async (method, path, payload) => {
      const res = await http(`${BASE}${path}`, {
        method,
        headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      // A gateway 5xx is not a verdict on the role. It must never read as
      // "allowed" (anything but 403 used to), so it is recorded and fails the
      // role for the stated reason instead.
      if (res.status >= 500) unanswered.push(`${method} ${path} -> ${res.status}`);
      return res.status;
    };

    // Each probe returns true when the action was ALLOWED. A 403 is a refusal;
    // anything else 2xx is success. A 4xx that is not 403 means the request was
    // permitted and rejected on its merits, which still counts as allowed.
    const attempts = {
      read: async () => (await call('GET', `/api/v1/projects/${probe.projectKey}`)) === 200,
      comment: async () => (await call('POST', `/api/v1/issues/${victim.key}/comments`, { body: `rbac probe ${tag}` })) !== 403,
      claim: async () => (await call('POST', `/api/v1/issues/${victim.key}/claim`, {})) !== 403,
      create: async () => (await call('POST', `/api/v1/issues`, { project: probe.projectKey, title: `rbac probe ${tag} ${role}` })) !== 403,
      editAny: async () => (await call('PATCH', `/api/v1/issues/${victim.key}`, { priority: 'medium' })) !== 403,
      manageSprints: async () => (await call('POST', `/api/v1/projects/${probe.projectKey}/sprints`, { name: `rbac probe ${tag} ${role}` })) !== 403,
      // Granted to an account this run made, never to a real person. This used
      // to grant `matt` viewer and then, in the finally, delete EVERY
      // project_members row matt had, in every project, because the cleanup
      // keyed on the handle alone. The grant now lands in the probe project
      // and goes away when the project does.
      grantRole: async () => (await call('POST', `/api/v1/projects/${probe.projectKey}/members`, { handle: grantee, role: 'viewer' })) !== 403,
      settings: async () => (await call('PATCH', `/api/v1/projects/${probe.projectKey}`, { description: null })) !== 403,
    };

    const allowed = [];
    for (const [name, run] of Object.entries(attempts)) {
      if (await run()) allowed.push(name);
      // Undo anything that stuck, so the next role starts from the same place.
      if (name === 'claim') await db.query(
        `update squareup.issues set claim_actor_id = null, claim_at = null, claim_expires_at = null
          where upper(key) = upper($1)`, [victim.key]);
    }

    const want = EXPECTED[role];
    const missing = want.filter((c) => !allowed.includes(c));
    const extra = allowed.filter((c) => !want.includes(c));
    if (unanswered.length) {
      check(`${role}: every probe got an answer`, false, `(${unanswered.join('; ')})`);
      continue;
    }
    check(`${role}: can do exactly its own capabilities`, missing.length === 0 && extra.length === 0,
      missing.length || extra.length
        ? `(missing ${missing.join(',') || 'none'}; NOT ALLOWED but did ${extra.join(',') || 'none'})`
        : `(${allowed.join(', ')})`);
  }

  // ---- #40: a human keys the agents they registered; those agents inherit reach.
  {
    const humans = {};
    for (const who of ['reg', 'other']) {
      const handle = `rbac_${who}_${tag}`;
      const password = randomBytes(18).toString('base64url');
      await db.query(
        `insert into squareup.actors (kind, handle, display_name, password_hash, access) values ('human',$1,$2,$3,'scoped')`,
        [handle, `RBAC ${who}`, hash(password)]);
      made.push(handle);
      const login = await http(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ handle, password }),
      });
      const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
      humans[who] = { handle, cookie };
    }
    const as = (who) => async (method, path, payload, extra = {}) => {
      const res = await http(`${BASE}${path}`, {
        method,
        headers: { cookie: humans[who].cookie, 'Content-Type': 'application/json', 'User-Agent': UA, ...extra },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, json };
    };
    const withKey = (key, path) => http(`${BASE}${path}`, { headers: { Authorization: `Bearer ${key}`, 'User-Agent': UA } });
    const reg = as('reg');
    const other = as('other');

    const born = await reg('POST', '/api/v1/agents', { prefix: 'rbacprobe', title: `rbac probe ${tag}` }, { 'Idempotency-Key': `rbac-${tag}-reg` });
    const agent = born.json?.actor;
    check('scoped human can register an agent', born.status === 201 && Boolean(agent?.handle), `(${born.status})`);
    check('the agent is born with its registrar\'s reach', agent?.access === 'scoped', `(access=${agent?.access})`);

    const keyed = await reg('POST', '/api/v1/keys', { name: `rbac probe ${tag}`, actor: agent?.handle });
    check('registrar can key its own agent', keyed.status === 201 && Boolean(keyed.json?.plaintext), `(${keyed.status})`);
    if (keyed.json?.plaintext) {
      const me = await (await withKey(keyed.json.plaintext, '/api/v1/me')).json().catch(() => null);
      check('that key acts as the agent, not the human', me?.actor?.handle === agent?.handle, `(${me?.actor?.handle})`);
      const peek = await withKey(keyed.json.plaintext, `/api/v1/projects/${probe.projectKey}`);
      check('the scoped agent cannot see a project it was not granted', peek.status === 403 || peek.status === 404, `(${peek.status})`);
    }
    const poach = await other('POST', '/api/v1/keys', { name: `rbac probe ${tag} poach`, actor: agent?.handle });
    check('another human cannot key an agent they did not register', poach.status === 403, `(${poach.status})`);
    const human = await reg('POST', '/api/v1/keys', { name: `rbac probe ${tag} human`, actor: humans.other.handle });
    check('a non-admin cannot key another human', human.status === 403, `(${human.status})`);
    const admin = await reg('POST', '/api/v1/keys', { name: `rbac probe ${tag} admin`, actor: agent?.handle, scopes: ['read', 'admin'] });
    check('a non-admin cannot give its agent the admin scope', admin.status === 403, `(${admin.status})`);
  }
} finally {
  // Order matters here, and it did not used to.
  //
  // The project goes first. It takes its issues, comments, sprints, statuses,
  // events, chat messages, room and every project_members row with it by
  // cascade, including the grantRole grant, so nothing below has to keep a
  // table list in step with the schema.
  if (probe) await dropProbeProject(db, probe);

  // Then the accounts, which are global and outlive any project. Agents
  // registered by the probe humans, and their keys, go first: deleting the
  // humans would only null created_by and leave the agents behind.
  await db.query(`delete from squareup.api_keys k using squareup.actors a
                   where k.actor_id = a.id and (a.handle like $1 or a.created_by in
                     (select id from squareup.actors where handle like $1))`, [`rbac_%_${tag}`]);
  await db.query(`delete from squareup.actors where kind = 'agent' and created_by in
                     (select id from squareup.actors where handle like $1)`, [`rbac_%_${tag}`]);
  await db.query(`delete from squareup.actors where handle like $1`, [`rbac_%_${tag}`]);

  // Only now count. Anything still titled after this run is a row that landed
  // somewhere OTHER than the project just dropped, which is the whole claim
  // SQ-804 makes about this probe.
  //
  // The count used to sit AFTER a `delete from squareup.issues where title like
  // $1` on the identical pattern, so it read zero whatever had happened and
  // could not have reported the twelve `rbac probe victim` tickets that were
  // sitting on the board when it was written. Counting before the sweep is what
  // makes it an assertion rather than a description of the line above it.
  const { rows: [{ left }] } = await db.query(
    `select count(*)::int as left from squareup.issues where title like $1`, [`rbac probe %${tag}%`]);
  check('the run leaves no issue outside its own project', left === 0, `(${left} left)`);

  // Swept after the count, so a failure is reported AND the board is left
  // clean. Leaving the evidence on a real board to prove a point is not a
  // trade this probe gets to make.
  if (left > 0) {
    await db.query(`delete from squareup.chat_messages where issue_id in (select id from squareup.issues where title like $1)`, [`rbac probe %${tag}%`]);
    await db.query(`delete from squareup.events where issue_id in (select id from squareup.issues where title like $1)`, [`rbac probe %${tag}%`]);
    await db.query(`delete from squareup.comments where body_markdown like $1`, [`rbac probe %${tag}%`]);
    await db.query(`delete from squareup.issues where title like $1`, [`rbac probe %${tag}%`]);
  }
  await db.query(`delete from squareup.sprints where name like $1`, [`rbac probe ${tag}%`]);
  await db.end();
}

http.report();
console.log(failures ? `\n${failures} role(s) did not match the matrix` : '\nthe role matrix holds');
process.exit(failures ? 1 : 0);
