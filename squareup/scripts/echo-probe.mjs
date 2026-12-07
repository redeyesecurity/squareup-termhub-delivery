#!/usr/bin/env node
/**
 * The board answers back (#56): a person's comment, move, or assignment on an
 * issue an agent holds echoes into the room, mentioning the agent, with the
 * issue linked. An agent's own comment echoes nothing.
 *
 *   doppler run -- node scripts/echo-probe.mjs [base-url]
 */
import { randomBytes, scryptSync } from 'node:crypto';
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';
import { createProbeProject, dropProbeProject, sweepStaleProbeProjects } from './lib/probe-project.mjs';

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
function hash(pw) {
  const salt = randomBytes(16);
  const dk = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
}

const tag = randomBytes(3).toString('hex');
const human = `echo_${tag}`;
const password = randomBytes(18).toString('base64url');
let agentHandle = null;
let issueKey = null;
let probe = null;

try {
  // A run that died before its finally left a project behind. Clear those first,
  // by name pattern AND age, before adding another.
  const swept = await sweepStaleProbeProjects(db);
  if (swept.projects || swept.rooms) console.log(`  swept ${swept.projects} stale probe project(s), ${swept.rooms} room(s)`);

  // SQ-799: this issue gets handed to the fleet and commented on by a person,
  // which is exactly what echo.ts broadcasts. Filed against SQ it echoed into
  // #main, so the fleet was told to claim a ticket this script then deleted.
  // Its own project with its own bound room gets the identical echo path with
  // nobody listening.
  probe = await createProbeProject(db, tag, { name: 'Echo probe' });
  const { rows: [h] } = await db.query(
    `insert into squareup.actors (kind, handle, display_name, password_hash, access) values ('human',$1,$2,$3,'full') returning id`,
    [human, `Echo ${tag}`, hash(password)]);
  await db.query(`insert into squareup.project_members (project_id, actor_id, project_role) values ($1,$2,'owner')`, [probe.projectId, h.id]);

  const login = await http(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ handle: human, password }),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) { console.error('echo probe could not sign in'); process.exit(1); }
  const asHuman = async (method, path, payload) => {
    const res = await http(`${BASE}${path}`, {
      method, headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  // The person registers and keys an agent, then files an issue the agent claims.
  const reg = await asHuman('POST', '/api/v1/agents', { prefix: 'echoprobe', title: `echo probe ${tag}`, with_key: true });
  agentHandle = reg.data?.actor?.handle;
  const agentKey = reg.data?.key;
  check('a person can register and key a probe agent', reg.status === 201 && Boolean(agentKey), `(${reg.status})`);
  const asAgent = async (method, path, payload) => {
    const res = await http(`${BASE}${path}`, {
      method, headers: { Authorization: `Bearer ${agentKey}`, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  const made = await asHuman('POST', '/api/v1/issues', { project: probe.projectKey, title: `echo probe ${tag}` });
  issueKey = made.data?.issue?.key ?? made.data?.key;
  check('the person files an issue', made.status === 201 && Boolean(issueKey), `(${made.status})`);
  // The probe's issue is synthetic and belongs to no sprint, so the sprint-scope
  // lock (#103) refuses a plain claim on it. The override is exactly what this
  // is: deliberate off-sprint work, claimed with a reason that gets recorded.
  // Using it here also exercises that path on every preview build.
  const claimed = await asAgent('POST', `/api/v1/issues/${issueKey}/claim`,
    { override_sprint: true, reason: `echo probe ${tag}, synthetic issue outside any sprint` });
  check('the agent claims it', claimed.status === 200 || claimed.status === 201, `(${claimed.status})`);

  const { rows: [mainRoom] } = await db.query(`select id from squareup.chat_rooms where key = 'main'`);
  // Where the echoes are now READ from. If the binding regressed they would
  // land in #main instead and every check below would report zero echoes, so
  // this room is also the assertion that the binding works.
  const roomId = probe.roomId;
  const mainFloor = (await db.query(`select coalesce(max(id),0)::bigint as m from squareup.chat_messages where room_id = $1`, [mainRoom.id])).rows[0].m;
  const latest = async () => (await db.query(`select coalesce(max(id),0)::bigint as m from squareup.chat_messages where room_id = $1`, [roomId])).rows[0].m;
  const echoesSince = async (floor) => (await db.query(
    `select m.id, m.body_markdown, m.mentions, a.handle as author, i.key as issue_key
       from squareup.chat_messages m left join squareup.actors a on a.id = m.author_id left join squareup.issues i on i.id = m.issue_id
      where m.room_id = $1 and m.id > $2 and i.key = $3 order by m.id`, [roomId, floor, issueKey])).rows;

  // 1. The person comments.
  let floor = await latest();
  const commented = await asHuman('POST', `/api/v1/issues/${issueKey}/comments`, { body: `go ahead, use the FY25 numbers (${tag})` });
  let echoes = await echoesSince(floor);
  check('a person\'s comment echoes into #main as that person, addressed to the room',
    commented.status === 201 && echoes.length === 1 && echoes[0].author === human
      && (echoes[0].mentions ?? []).includes('fleet') && echoes[0].body_markdown.startsWith('@fleet ') && echoes[0].issue_key === issueKey,
    `(${commented.status}; ${echoes.length} echo(es)${echoes[0] ? `: ${echoes[0].body_markdown.slice(0, 80)}` : ''}; route said echoed=${JSON.stringify(commented.data?.echoed ?? null)})`);
  check('the echo quotes the comment', Boolean(echoes[0]?.body_markdown.includes('FY25')));
  check('no echo names the agent', !echoes.some((e) => e.body_markdown.includes(agentHandle)));

  // 2. The person moves it out of Blocked.
  floor = await latest();
  const blocked = await asHuman('PATCH', `/api/v1/issues/${issueKey}`, { status: 'Blocked' });
  const unblocked = await asHuman('PATCH', `/api/v1/issues/${issueKey}`, { status: 'In Progress' });
  echoes = await echoesSince(floor);
  check('each move by a person echoes, naming both statuses',
    blocked.status === 200 && unblocked.status === 200 && echoes.length === 2 && /Blocked -> In Progress/.test(echoes[1]?.body_markdown ?? ''),
    `(${blocked.status}/${unblocked.status}; ${echoes.length} echo(es)${echoes[1] ? `: ${echoes[1].body_markdown.slice(0, 80)}` : ''})`);

  // 2b. The person hands it to the fleet, then a person writes @human in a comment.
  floor = await latest();
  const toFleet = await asHuman('PATCH', `/api/v1/issues/${issueKey}`, { team: 'fleet' });
  echoes = await echoesSince(floor);
  check('handing an issue to the fleet says @fleet ... up for grabs',
    toFleet.status === 200 && echoes.length === 1 && /^@fleet .* up for grabs:/.test(echoes[0]?.body_markdown ?? '') && (echoes[0]?.mentions ?? []).includes('fleet'),
    `(${toFleet.status}; ${echoes[0]?.body_markdown.slice(0, 80) ?? 'no echo'})`);
  floor = await latest();
  const ask = await asHuman('POST', `/api/v1/issues/${issueKey}/comments`, { body: `@human can you sign this off (${tag})` });
  const { rows: [afterAsk] } = await db.query(
    `select t.key as team from squareup.issues i left join squareup.teams t on t.id = i.team_id where i.key = $1`, [issueKey]);
  echoes = await echoesSince(floor);
  check('@human in a comment hands the issue to the Humans team and the room hears it',
    ask.status === 201 && afterAsk?.team === 'humans' && echoes.some((e) => /^@human .* needs a person:/.test(e.body_markdown)),
    `(${ask.status}; team=${afterAsk?.team}; ${echoes.length} echo(es))`);
  await asHuman('PATCH', `/api/v1/issues/${issueKey}`, { team: '' });

  // 3. The agent comments and moves: silence.
  floor = await latest();
  const agentSays = await asAgent('POST', `/api/v1/issues/${issueKey}/comments`, { body: `on it (${tag})` });
  const agentMoves = await asAgent('PATCH', `/api/v1/issues/${issueKey}`, { status: 'In Review' });
  echoes = await echoesSince(floor);
  check('an agent\'s own comment and move echo nothing', agentSays.status === 201 && agentMoves.status === 200 && echoes.length === 0,
    `(${agentSays.status}/${agentMoves.status}; ${echoes.length} echo(es))`);

  // 4. SQ-799. Everything above drove the echo path on purpose; none of it may
  // have reached the room the fleet reads. Counting ALL new messages in #main,
  // not only ones carrying this issue, because the failure being guarded
  // against is a line addressed to @fleet, whatever it is attached to.
  const { rows: [leaked] } = await db.query(
    `select count(*)::int as n, coalesce(min(body_markdown), '') as first
       from squareup.chat_messages where room_id = $1 and id > $2`, [mainRoom.id, mainFloor]);
  check('nothing the probe did reached #main', Number(leaked.n) === 0,
    `(${leaked.n} message(s)${leaked.n ? `: ${leaked.first.slice(0, 90)}` : ''})`);
} finally {
  // The project takes its issues, statuses, events, comments and its room's
  // messages with it by cascade, so there is no list of tables to keep in step
  // with the schema here.
  if (probe) await dropProbeProject(db, probe);
  if (agentHandle) await db.query(`delete from squareup.actors where handle = $1`, [agentHandle]);
  await db.query(`delete from squareup.actors where handle = $1`, [human]);
  await db.end();
}

http.report();
console.log(failures ? `\n${failures} echo check(s) FAILED` : '\nthe board answers back');
process.exit(failures ? 1 : 0);
