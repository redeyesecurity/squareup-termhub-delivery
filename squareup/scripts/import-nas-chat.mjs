#!/usr/bin/env node
/**
 * Import the NAS agent-chat archive into SquareUP (SQ-12).
 *
 * Reads the daily JSONL the old server committed into ai-context, or the live
 * server's API if it is still up. Idempotent: a message is keyed by
 * (source, room, source_seq), so running it twice imports nothing twice, and it
 * can be run repeatedly during a cutover to catch up the tail.
 *
 * Two decisions worth knowing:
 *
 * 1. **Personalities are dropped.** The old `from` was `handle (rude Parisian
 *    waiter)`. The handle is the identity; the parenthetical was flavour, and
 *    Matt has retired it. The full original string is kept in `meta.from_raw`
 *    so nothing is actually lost.
 *
 * 2. **Room floors are preserved.** Anyone already in a room keeps full
 *    history; that is what they had. Nobody NEW inherits it, because the whole
 *    point of a floor is that a partner joining today cannot read yesterday.
 *    The import does not touch existing floors and does not add members.
 *
 *   doppler run -p squareup -c prd -- node scripts/import-nas-chat.mjs [dir] [--live]
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const SOURCE = 'nas-agent-chat';
const args = process.argv.slice(2);
const live = args.includes('--live');
const dir = args.find((a) => !a.startsWith('--')) ??
  '/Users/mattlucas/Documents/GitHub/ai-context/agent-chat/history';

const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

/**
 * Postgres text cannot hold a NUL byte, and the archive has some: a decade of
 * shell output pasted into chat will eventually carry one. Stripping is right
 * here rather than skipping the message, because the message is still the
 * record and one unprintable byte is not part of what anybody said.
 */
function clean(value) {
  if (typeof value !== 'string') return value;
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u0000/g, '');
}

/** `handle (some personality)` -> `handle`. The parenthetical was never identity. */
function parseFrom(raw) {
  const s = String(raw ?? '').trim();
  const m = s.match(/^([^\s(]+)/);
  return { handle: clean((m ? m[1] : s || 'unknown').toLowerCase()), raw: s };
}

async function loadFromFiles() {
  const out = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* a truncated tail line */ }
    }
  }
  return out;
}

async function loadFromApi() {
  const token = process.env.AGENT_CHAT_TOKEN;
  const base = process.env.AGENT_CHAT_URL ?? 'http://192.168.1.239:8095';
  const rooms = await (await fetch(`${base}/rooms`, { headers: { 'X-Chat-Token': token } })).json();
  const out = [];
  for (const room of Object.keys(rooms)) {
    let since = 0;
    for (;;) {
      const res = await fetch(`${base}/messages?room=${encodeURIComponent(room)}&since=${since}&limit=500`,
        { headers: { 'X-Chat-Token': token } });
      const page = await res.json();
      const list = Array.isArray(page) ? page : page.messages ?? [];
      if (!list.length) break;
      for (const m of list) out.push({ ...m, room: m.room ?? room });
      const last = Number(list[list.length - 1].seq ?? 0);
      if (!last || last <= since) break;
      since = last;
    }
  }
  return out;
}

const messages = live ? await loadFromApi() : await loadFromFiles();
console.log(`read ${messages.length} messages from ${live ? 'the live server' : dir}`);

// ---- rooms ----------------------------------------------------------------
const roomIds = new Map();
for (const key of new Set(messages.map((m) => m.room ?? 'main'))) {
  let row = (await db.query(`select id from squareup.chat_rooms where lower(key) = lower($1)`, [key])).rows[0];
  if (!row) {
    row = (await db.query(
      `insert into squareup.chat_rooms (key, name, topic) values ($1,$1,$2) returning id`,
      [key, `Imported from the NAS agent-chat server`])).rows[0];
    console.log(`  created room #${key}`);
  }
  roomIds.set(key, row.id);
}

// ---- actors ---------------------------------------------------------------
// Everyone who ever spoke gets an actor, so authorship survives the move. They
// are marked imported and given no key: an imported handle is a name in a
// transcript, not a credential.
const HUMANS = new Set(['matt', 'opus-matt', 'john']);
const actorIds = new Map();
const handles = new Set(messages.map((m) => parseFrom(m.from).handle));
for (const handle of handles) {
  const canonical = handle === 'opus-matt' ? 'matt' : handle;
  let row = (await db.query(`select id from squareup.actors where lower(handle) = lower($1)`, [canonical])).rows[0];
  if (!row) {
    row = (await db.query(
      `insert into squareup.actors (kind, handle, display_name, imported_from, active)
       values ($1,$2,$2,$3,false) returning id`,
      [HUMANS.has(canonical) ? 'human' : 'agent', canonical, SOURCE])).rows[0];
  }
  actorIds.set(handle, row.id);
}
console.log(`  ${handles.size} distinct senders mapped to actors`);

// ---- messages -------------------------------------------------------------
const ISSUE_REF = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;
const MENTION = /@([a-zA-Z0-9_-]{2,40})/g;

let inserted = 0;
let skipped = 0;
const failed = [];
for (const m of messages) {
  const room = m.room ?? 'main';
  const roomId = roomIds.get(room);
  const { handle, raw } = parseFrom(m.from);
  const body = clean(String(m.text ?? ''));
  const meta = {
    from_raw: clean(raw),
    ...(m.kind ? { kind: m.kind } : {}),
    ...(m.refs ? { refs: m.refs } : {}),
    ...(m.waiting_on ? { waiting_on: m.waiting_on } : {}),
  };
  const mentions = [...new Set([...body.matchAll(MENTION)].map((x) => x[1].toLowerCase()))];
  const refKey = [...body.matchAll(ISSUE_REF)][0]?.[1];
  const issueId = refKey
    ? (await db.query(`select id from squareup.issues where upper(key) = upper($1)`, [refKey])).rows[0]?.id ?? null
    : null;

  let res;
  try {
    res = await db.query(
    `insert into squareup.chat_messages
       (room_id, author_id, author_label, body_markdown, issue_id, mentions, created_at, source, source_seq, meta)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     on conflict do nothing returning id`,
    [roomId, actorIds.get(handle), clean(raw), body, issueId, mentions,
     m.ts ?? new Date().toISOString(), SOURCE, m.seq ?? null, clean(JSON.stringify(meta))]);
  } catch (err) {
    // One unimportable message must not abandon the other ten thousand, and it
    // must not pass silently either.
    failed.push({ room, seq: m.seq, why: String(err.message).slice(0, 90) });
    continue;
  }
  if (res.rowCount) inserted++; else skipped++;
}

console.log(`\ninserted ${inserted}, already present ${skipped}, failed ${failed.length}`);
if (failed.length) {
  console.log('  messages that could not be imported:');
  for (const f of failed.slice(0, 10)) console.log(`    ${f.room}#${f.seq}: ${f.why}`);
}

const summary = await db.query(
  `select r.key, count(*)::int as n, min(m.created_at)::date as first, max(m.created_at)::date as last
     from squareup.chat_messages m join squareup.chat_rooms r on r.id = m.room_id
    where m.source = $1 group by r.key order by n desc`, [SOURCE]);
console.table(summary.rows);

// Anyone already in a room keeps what they had; nobody new inherits it.
const floors = await db.query(
  `select r.key, count(*) filter (where mem.min_seq is null)::int as full_history,
          count(*) filter (where mem.min_seq is not null)::int as floored
     from squareup.chat_room_members mem join squareup.chat_rooms r on r.id = mem.room_id
    group by r.key order by r.key`);
console.log('\nroom membership floors (unchanged by this import):');
console.table(floors.rows);

await db.end();
