#!/usr/bin/env node
/**
 * Prove room archiving end to end on a live instance (#28 / SQ-99).
 *
 * Makes a throwaway room, posts into it, archives it into SQ, then asserts the
 * things the feature promises: the issue exists with the transcript and the
 * JSONL attachment, every ticket the room mentioned is linked, the room is
 * frozen (post 410, presence 410, gone from the default list, still readable),
 * and a share link minted before the archive still reads. Cleans up after.
 *
 *   doppler run -p squareup -c prd -- node scripts/archive-probe.mjs [baseUrl]
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';
import { createProbeProject, dropProbeProject, sweepStaleProbeProjects } from './lib/probe-project.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const http = makeFetch({ retryWrites: true });
const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

let failures = 0;
const check = (n, ok, d = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${n}${d ? '  ' + d : ''}`); if (!ok) failures++; };
const tag = randomBytes(3).toString('hex');
const room = `archtest-${tag}`;
let issueKey = null;
let probe = null;

const login = await http(`${BASE}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
  body: JSON.stringify({ handle: 'matt', password: process.env.SQUAREUP_MATT_PASSWORD }),
});
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
if (!cookie) { console.error('could not sign in'); process.exit(1); }
const H = { cookie, 'Content-Type': 'application/json', 'User-Agent': UA };
const api = async (method, path, data) => {
  const r = await http(`${BASE}${path}`, { method, headers: H, body: data ? JSON.stringify(data) : undefined });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { s: r.status, j };
};

try {
  // SQ-804. This archived into SQ, so every deploy and every preview created a
  // real SQ ticket and hard-deleted it. Roughly 714 SQ numbers have been
  // allocated and destroyed that way. Its own throwaway project gets the
  // identical code path with nothing real involved.
  const swept = await sweepStaleProbeProjects(db);
  if (swept.projects || swept.rooms) console.log(`  swept ${swept.projects} stale probe project(s), ${swept.rooms} room(s)`);
  probe = await createProbeProject(db, tag, { name: 'Archive probe' });
  // matt is who both of these sign in as, and a probe project starts with no
  // members, so the capability check would refuse the create. The membership
  // goes away with the project.
  await db.query(
    `insert into squareup.project_members (project_id, actor_id, project_role)
     select $1, id, 'owner' from squareup.actors where lower(handle) = 'matt'`,
    [probe.projectId]);

  await api('POST', '/api/v1/chat/rooms', { key: room, topic: `archive probe ${tag}` });
  for (const t of [`first line ${tag}`, `mentions SQ-1 and SQ-2 ${tag}`, `last line ${tag}`]) {
    await api('POST', `/api/v1/chat/rooms/${room}/messages`, { body: t });
  }
  const share = await api('POST', `/api/v1/chat/rooms/${room}/share`, { label: `probe ${tag}`, include_history: true });
  const shareToken = share.j?.link?.token;

  console.log('\n  archiving');
  const arch = await api('POST', `/api/v1/chat/rooms/${room}/archive`, { project: probe.projectKey });
  // Keyed to the probe project rather than to SQ. The shape is what is being
  // asserted, not which project it landed in.
  // No template literal here on purpose. `\d` inside a template collapses to a
  // literal `d`, so the obvious `new RegExp(`^${key}-\d+$`)` silently becomes
  // `^KEY-d+$` and never matches, which reds the probe for a reason that has
  // nothing to do with archiving. The digits are checked with a regex LITERAL,
  // where the escape means what it looks like.
  const keyShape = (k) => typeof k === 'string'
    && k.startsWith(`${probe.projectKey}-`)
    && /^\d+$/.test(k.slice(probe.projectKey.length + 1));
  check('archive returns 201 with an issue key', arch.s === 201 && keyShape(arch.j?.issue ?? ''), `(${arch.s} ${arch.j?.issue ?? arch.j?.error?.code ?? ''})`);
  issueKey = arch.j?.issue ?? null;
  check('it counted the messages', arch.j?.messages === 3, `(${arch.j?.messages})`);
  check('it found the referenced tickets', arch.j?.referenced === 2, `(${arch.j?.referenced})`);

  if (issueKey) {
    const issue = await api('GET', `/api/v1/issues/${issueKey}`);
    check('the archive issue is readable', issue.s === 200, `(${issue.s})`);
    check('its body carries the transcript', issue.j?.issue?.body_markdown?.includes(`last line ${tag}`) === true);
    check('its body names the room', issue.j?.issue?.body_markdown?.startsWith(`# Archive of #${room}`) === true);
    check('it is closed, not open work', issue.j?.issue?.status_category === 'done', `(${issue.j?.issue?.status_name})`);
    const linked = (issue.j?.links ?? []).map((l) => l.key).sort();
    check('it links the tickets the room mentioned', linked.join(',') === 'SQ-1,SQ-2', `(${linked.join(',') || 'none'})`);
    const att = await api('GET', `/api/v1/issues/${issueKey}/attachments`);
    const jsonl = (att.j?.attachments ?? []).find((a) => a.filename === `${room}-archive.jsonl`);
    check('the full JSONL is attached', Boolean(jsonl), jsonl ? `(${jsonl.size_bytes} bytes)` : '');
  }

  console.log('\n  the room is frozen');
  const post = await api('POST', `/api/v1/chat/rooms/${room}/messages`, { body: 'after archive' });
  check('posting is refused with 410', post.s === 410, `(${post.s} ${post.j?.error?.code ?? ''})`);
  const pres = await api('POST', `/api/v1/chat/rooms/${room}/presence`, {});
  check('presence is refused with 410', pres.s === 410, `(${pres.s})`);
  const read = await api('GET', `/api/v1/chat/rooms/${room}/messages`);
  check('reading still works', read.s === 200 && (read.j?.messages ?? []).length === 3, `(${read.s}, ${(read.j?.messages ?? []).length} msgs)`);
  const list = await api('GET', '/api/v1/chat/rooms');
  check('gone from the default room list', !(list.j?.rooms ?? []).some((r) => r.key === room));
  const listAll = await api('GET', '/api/v1/chat/rooms?archived=true');
  check('present with ?archived=true', (listAll.j?.rooms ?? []).some((r) => r.key === room));
  const again = await api('POST', `/api/v1/chat/rooms/${room}/archive`, { project: probe.projectKey });
  check('archiving twice is a 409', again.s === 409, `(${again.s})`);
  if (shareToken) {
    const pub = await http(`${BASE}/api/share/${shareToken}/messages`);
    const pj = await pub.json().catch(() => null);
    check('a share link minted before still reads', pub.status === 200 && (pj?.messages ?? []).length === 3, `(${pub.status})`);
  }
  const { rows: [ev] } = await db.query(`select count(*)::int as n from squareup.events where kind = 'chat.room_archived' and to_value = $1`, [room]);
  check('an event was recorded', ev.n === 1);
} finally {
  // The project takes its issues, statuses, events and its room with it by
  // cascade, so nothing below has to keep a table list in step with the schema.
  if (probe) await dropProbeProject(db, probe);
  if (issueKey) await db.query(`delete from squareup.issues where upper(key) = upper($1)`, [issueKey]);
  await db.query(`delete from squareup.chat_rooms where key = $1`, [room]);
  await db.query(`delete from squareup.events where to_value = $1 and kind = 'chat.room_archived'`, [room]);
  await db.end();
}
http.report();
console.log(failures ? `\n${failures} archive check(s) FAILED` : '\nroom archiving holds');
process.exit(failures ? 1 : 0);
