#!/usr/bin/env node
/**
 * Prove the reach boundary, rather than reason about it.
 *
 * This exists because the last hole was a lock enforced on the pages and
 * forgotten on the API, and the way that was found was signing in as a real
 * account and asking what it could reach. So: create a throwaway scoped actor, add it
 * to exactly one project and one room, and walk every read surface asserting it
 * sees that and nothing else. Then delete it.
 *
 *   doppler run -p squareup -c prd -- node scripts/access-probe.mjs [baseUrl]
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const http = makeFetch({ retryWrites: true });

const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

const handle = `probe_${randomBytes(4).toString('hex')}`;
const password = randomBytes(18).toString('base64url');
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

try {
  // The probe is scoped to SQ and #main only. BIDS and #joint are
  // the things it must not be able to reach.
  const { rows: [pw] } = await db.query(`select squareup.age_label(now()) as x`); void pw;
  const scrypt = await import('node:crypto');
  const salt = randomBytes(16);
  const dk = scrypt.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  const hash = `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;

  const { rows: [actor] } = await db.query(
    `insert into squareup.actors (kind, handle, display_name, password_hash, access, must_change_password)
     values ('human',$1,'Access probe',$2,'scoped',false) returning id`, [handle, hash]);
  const { rows: [sq] } = await db.query(`select id from squareup.projects where key = 'SQ'`);
  const { rows: [main] } = await db.query(`select id from squareup.chat_rooms where key = 'main'`);
  await db.query(`insert into squareup.project_members (project_id, actor_id) values ($1,$2)`, [sq.id, actor.id]);
  const { rows: [head] } = await db.query(
    `select coalesce(max(id),0)::text as m from squareup.chat_messages where room_id = $1`, [main.id]);
  await db.query(
    `insert into squareup.chat_room_members (room_id, actor_id, min_seq) values ($1,$2,$3)`,
    [main.id, actor.id, head.m]);

  const login = await http(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ handle, password }),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  check('scoped actor can sign in', login.status === 200 && Boolean(cookie), `(${login.status})`);
  if (!cookie) throw new Error('no session cookie; cannot probe');

  // A 5xx is never a pass. The actor-directory check once went green while the
  // route was erroring and returning nothing, which is a filter that only
  // "works" because it is broken, so every response is screened here.
  const serverErrors = [];
  const get = async (path) => {
    const res = await http(`${BASE}${path}`, { headers: { cookie, 'User-Agent': UA } });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* an html page */ }
    if (res.status >= 500) serverErrors.push(`${path} -> ${res.status}`);
    return { status: res.status, data, text };
  };

  console.log('\n  what it SHOULD see');
  const projects = await get('/api/v1/projects');
  check('projects: exactly SQ', projects.data?.projects?.length === 1 && projects.data.projects[0].key === 'SQ',
    `(${(projects.data?.projects ?? []).map((p) => p.key).join(',') || 'none'})`);

  const sqIssues = await get('/api/v1/issues?project=SQ&limit=200');
  check('issues in SQ are visible', (sqIssues.data?.count ?? 0) > 0, `(${sqIssues.data?.count})`);

  console.log('\n  what it MUST NOT see');
  const bids = await get('/api/v1/issues?project=BIDS');
  check('BIDS issues hidden', (bids.data?.count ?? -1) === 0, `(count ${bids.data?.count})`);

  const all = await get('/api/v1/issues?limit=500');
  const leaked = (all.data?.issues ?? []).filter((i) => i.project_key !== 'SQ');
  check('unfiltered issue list leaks nothing', leaked.length === 0,
    leaked.length ? `(leaked ${leaked.map((i) => i.key).slice(0, 5).join(',')})` : '');

  const bidsProject = await get('/api/v1/projects/BIDS');
  check('BIDS project detail 404s', bidsProject.status === 404, `(${bidsProject.status})`);

  const bidsBoard = await get('/api/v1/projects/BIDS/board');
  check('BIDS board 404s', bidsBoard.status === 404, `(${bidsBoard.status})`);

  const bidsIssue = await get('/api/v1/issues/BIDS-1');
  check('a BIDS issue by key 404s', bidsIssue.status === 404, `(${bidsIssue.status})`);

  const rooms = await get('/api/v1/chat/rooms');
  const roomKeys = (rooms.data?.rooms ?? []).map((r) => r.key);
  check('room index shows only #main', roomKeys.length === 1 && roomKeys[0] === 'main', `(${roomKeys.join(',') || 'none'})`);

  // The team view (#47): a scoped actor sees the fleet it belongs to and no
  // other, and the numbers inside are computed over what it can see.
  const team = await get('/api/v1/team?window=all');
  check('team view answers for a scoped actor', team.status === 200, `(${team.status})`);
  const fleets = team.data?.fleets ?? [];
  const foreign = fleets.filter((f) => f.human?.handle !== handle && !(f.members ?? []).some((m) => m.handle === handle));
  check('team view shows only the fleet this actor belongs to', fleets.length >= 1 && foreign.length === 0,
    `(${fleets.length} fleet(s), ${foreign.length} foreign: ${foreign.map((f) => f.human?.handle ?? 'none').join(',') || 'none'})`);

  const joint = await get('/api/v1/chat/rooms/joint/messages');
  check('#joint answers like a room that does not exist', joint.status === 404, `(${joint.status})`);

  // The floor is the room's max id at join time. Anything posted AFTER that
  // is legitimately visible, and #main is a live room, so "the list is empty"
  // raced every agent that spoke during the probe's ~200ms window. The
  // property is that nothing at or below the floor comes back.
  const history = await get('/api/v1/chat/rooms/main/messages?since=0');
  const under = (history.data?.messages ?? []).filter((m) => Number(m.id) <= Number(head.m));
  check('#main history below the floor is hidden', history.status === 200 && under.length === 0,
    `(${under.length} at or below floor ${head.m}, ${(history.data?.messages ?? []).length} after it)`);

  const search = await get('/api/v1/search?q=bid');
  const searchLeak = (search.data?.issues ?? []).filter((i) => i.project_key !== 'SQ');
  check('search leaks nothing', searchLeak.length === 0,
    searchLeak.length ? `(${searchLeak.map((i) => i.key).join(',')})` : '');

  const events = await get('/api/v1/events?since=0&limit=500');
  const eventLeak = (events.data?.events ?? []).filter((e) => e.project_key && e.project_key !== 'SQ');
  check('event stream leaks nothing', eventLeak.length === 0,
    eventLeak.length ? `(${eventLeak.length} foreign events)` : '');

  const actors = await get('/api/v1/actors');
  const visibleActors = actors.data?.actors ?? [];
  // The invariant, not a magic number. Sharing a room with somebody means you
  // can see them; that is what a room is. What must not happen is seeing an
  // actor you share nothing with. An earlier version asserted "fewer than the
  // fleet", which both passed while the route was 500ing AND would have failed
  // on correct behaviour once it was in a busy room.
  const { rows: allowed } = await db.query(
    `select distinct a.handle from squareup.actors a
      where a.id = $1
         or exists (select 1 from squareup.project_members m
                     where m.actor_id = a.id and m.project_id = $2)
         or exists (select 1 from squareup.chat_room_members r
                     where r.actor_id = a.id and r.room_id = $3)`,
    [actor.id, sq.id, main.id]);
  const allowedSet = new Set(allowed.map((r) => r.handle));
  const strangers = visibleActors.map((a) => a.handle).filter((h) => !allowedSet.has(h));
  check('actor directory shows nobody this actor shares nothing with',
    actors.status === 200 && strangers.length === 0,
    strangers.length ? `(leaked ${strangers.join(',')})` : `(${visibleActors.length} shared)`);
  check('...and it can still see itself',
    visibleActors.some((a) => a.handle === handle),
    `(${visibleActors.map((a) => a.handle).join(',') || 'none'})`);

  console.log('\n  what it MUST NOT do');
  const post = await http(`${BASE}/api/v1/chat/rooms`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ key: 'probe-room' }),
  });
  check('a scoped actor cannot create a room', post.status === 403, `(${post.status})`);

  const mkActor = await http(`${BASE}/api/v1/actors`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ handle: 'probe-agent', kind: 'agent' }),
  });
  check('a scoped actor cannot register an actor', mkActor.status === 403, `(${mkActor.status})`);
  console.log('');
  check('no surface returned a server error', serverErrors.length === 0, serverErrors.join(' '));
} finally {
  await db.query(`delete from squareup.actors where lower(handle) = lower($1)`, [handle]);
  await db.end();
}

http.report();
console.log(failures ? `\n${failures} access check(s) FAILED` : '\nreach boundary holds');
process.exit(failures ? 1 : 0);
