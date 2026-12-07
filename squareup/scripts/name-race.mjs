#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
/**
 * Fire N agent registrations at once and assert every name came back unique.
 *
 * This is the test the old file-based claim could not pass. Two agents starting
 * in the same second is the normal case for this fleet, not the edge case, and
 * the pool-file dance produced duplicate `marlin`s precisely because nothing
 * arbitrated the race. Here the unique index does, so the assertion is simply
 * that N concurrent calls yield N distinct handles.
 *
 *   doppler run -p squareup -c prd -- node scripts/name-race.mjs [baseUrl] [n]
 */
import pg from 'pg';
import { makeFetch } from './lib/http.mjs';

const BASE = (process.argv[2] ?? process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const N = Number(process.argv[3] ?? 24);
const PREFIX = `racetest${randomBytes(3).toString('hex')}`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const http = makeFetch();

const db = new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// Sign in as matt and mint a temporary key, so this exercises the real path.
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
  body: JSON.stringify({ name: 'name-race (temporary)', scopes: ['read', 'write'] }),
});
const { key: keyRow, plaintext } = await keyRes.json();

const runId = `race-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const created = [];
try {
  // A cancelled run (concurrency cancel-in-progress) never reaches its finally,
  // so its agents outlive it. A per-run prefix keeps this run's count and
  // cleanup to its own rows; anything older than an hour is somebody's litter
  // and gets swept here, before the count, so it cannot fail a later run.
  await db.query(`delete from squareup.actors where handle like 'racetest%' and created_at < now() - interval '1 hour'`);
  console.log(`\n  firing ${N} registrations at once, prefix "${PREFIX}"`);

  // A reset connection is the host declining to open 24 TLS sessions at once,
  // not the allocator handing out a duplicate name. Those are different
  // failures and conflating them would either fail this check for the wrong
  // reason or, worse, teach us to ignore it. Transport errors are retried,
  // counted, and reported separately.
  let transportRetries = 0;
  let replays = 0;
  const register = async (idemKey, attempt = 0) => {
    try {
      const r = await fetch(`${BASE}/api/v1/agents`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${plaintext}`,
          'Content-Type': 'application/json',
          // The retry below is the exact case this header exists for: the first
          // attempt may well have succeeded and had its response eaten.
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({ prefix: PREFIX }),
      });
      if (r.headers.get('idempotent-replay') === 'true') replays++;
      const text = await r.text();
      let d = null;
      try { d = JSON.parse(text); } catch {
        // A cold Netlify preview answers 404/5xx in TEXT before the function is
        // warm (#44). That is the host, not the app; retry like a reset.
        throw Object.assign(new Error(`non-JSON ${r.status}`), { cause: { code: `cold:${r.status}` } });
      }
      return { status: r.status, d };
    } catch (err) {
      if (attempt >= 3) return { status: 0, d: null, transport: String(err?.cause?.code ?? err) };
      transportRetries++;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      return register(idemKey, attempt + 1);
    }
  };

  // A quarter of the keys are fired TWICE at once: the retry-while-in-flight
  // case that once made 25 agents from 24 keys (#51). A duplicate must come
  // back as a replay of the first answer or as 409 in_progress, never as an
  // agent of its own.
  const DUPES = Math.max(1, Math.floor(N / 4));
  const [results, dupes] = await Promise.all([
    Promise.all(Array.from({ length: N }, (_, i) => register(`${runId}-${i}`))),
    Promise.all(Array.from({ length: DUPES }, (_, i) => register(`${runId}-${i}`))),
  ]);
  const undelivered = results.filter((r) => r.status === 0);
  if (transportRetries) {
    console.log(`  (${transportRetries} connection(s) reset and were retried; that is the host, not the allocator)`);
  }
  if (replays) {
    console.log(`  (${replays} retry(ies) got the original response back instead of a second agent)`);
  }
  if (undelivered.length) {
    console.log(`  note: ${undelivered.length} request(s) never got through (${undelivered[0].transport}).`);
    console.log('  That is a test-environment problem, not a name collision, but it does mean');
    console.log('  this run proved uniqueness across fewer than the requested number.');
  }

  const ok = results.filter((r) => r.status === 201);
  const handles = ok.map((r) => r.d.actor.handle);
  created.push(...handles);

  const delivered = results.filter((r) => r.status !== 0);
  check('every delivered call succeeded', ok.length === delivered.length, `(${ok.length}/${delivered.length})`);
  check('enough calls got through to be meaningful', delivered.length >= Math.ceil(N * 0.6),
    `(${delivered.length}/${N})`);
  check('every name is unique', new Set(handles).size === handles.length,
    `(${new Set(handles).size} distinct of ${handles.length})`);
  check('every name is well formed',
    handles.every((h) => new RegExp(`^${PREFIX}-[a-z]+_\\d{2,4}$`).test(h)),
    `(e.g. ${handles.slice(0, 3).join(', ')})`);
  check('the prefix is applied', handles.every((h) => h.startsWith(`${PREFIX}-`)));

  // #84: no two agents of this run share a word. All N registrations read the
  // same held set before drawing, so this is the transaction-scoped word lock
  // being exercised by real concurrency, not the exclusion by itself.
  const words = handles.map((h) => h.slice(PREFIX.length + 1).split('_')[0]);
  check('no two concurrent registrations share a word', new Set(words).size === words.length,
    `(${new Set(words).size} distinct words of ${words.length}; a word held by an active agent is not reissued)`);

  const retried = ok.filter((r) => r.d.attempts > 1).length;
  console.log(`  (${retried} of ${N} needed a retry, which is the race being arbitrated rather than lost)`);

  // The database is the arbiter, so confirm there too rather than trusting the responses.
  const { rows } = await db.query(
    `select count(*)::int as n, count(distinct lower(handle))::int as distinct_n
       from squareup.actors where handle like $1`, [`${PREFIX}-%`]);
  // The check that caught the duplicate-agent bug: a retried request whose
  // first attempt quietly succeeded must not leave a second agent behind.
  const claimed = new Set([...ok, ...dupes.filter((r) => r.status === 201)].map((r) => r.d?.actor?.handle));
  // A request the host never answered (reset or cold-start text on every
  // attempt) may still have registered its agent server-side; the response was
  // eaten, not the write. Such a row is explained, not a duplicate: the real
  // property is that every row beyond the claimed set is covered by an
  // undelivered request, and none is a second copy of a claimed name.
  check('every agent row is claimed by a response or explained by an undelivered request',
    rows[0].n === rows[0].distinct_n && rows[0].n >= claimed.size && rows[0].n - claimed.size <= undelivered.length,
    `(${rows[0].n} rows, ${rows[0].distinct_n} distinct, ${claimed.size} claimed, ${undelivered.length} undelivered)`);
  // A duplicate the host never answered (reset, or a 502 off a cold instance)
  // proves nothing either way; it is reported, not counted against the
  // property. The property is that every ANSWERED duplicate replayed or was
  // told to wait, and that no duplicate produced an agent of its own.
  const answered = dupes.filter((r) => r.status > 0 && r.status < 500);
  const dupeOk = answered.every((r) => r.status === 409 || (r.status === 201 && claimed.has(r.d?.actor?.handle)));
  const dupeNew = dupes.filter((r) => r.status === 201 && !ok.some((o) => o.d?.actor?.handle === r.d?.actor?.handle));
  check('a duplicate in flight replays or waits, never registers a second agent', dupeOk && dupeNew.length === 0,
    `(${DUPES} duplicates: ${dupes.filter((r) => r.status === 201).length} replayed, ${dupes.filter((r) => r.status === 409).length} told to wait, ${dupes.length - answered.length} unanswered by the host, ${dupeNew.length} extra agent(s))`);

  console.log('  (the collision path is checked deterministically by scripts/name-widening.mjs;\n   24 draws from ~15,000 combinations collide about 2% of the time, so a green\n   race run on its own says nothing about it)');

  // Same cold-start tolerance as the registrations: a 404/5xx text answer is
  // the host warming up, so retry before judging the app.
  let picked = { status: 0 };
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`${BASE}/api/v1/agents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${plaintext}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: 'i-picked-this-myself' }),
    }).catch(() => null);
    if (r) {
      const text = await r.text();
      try { JSON.parse(text); picked = { status: r.status }; break; } catch { picked = { status: r.status, cold: true }; }
    }
    await new Promise((res) => setTimeout(res, 300 * (attempt + 1)));
  }
  check('an agent cannot pick its own name', picked.status === 400, `(${picked.status}${picked.cold ? ' cold-start text' : ''})`);
} finally {
  await db.query(`delete from squareup.actors where handle like $1`, [`${PREFIX}-%`]);
  await db.query(`update squareup.api_keys set revoked_at = now() where id = $1`, [keyRow.id]);
  await db.end();
}

console.log(failures ? `\n${failures} check(s) FAILED` : `\n${N} concurrent registrations, ${N} distinct names`);
process.exit(failures ? 1 : 0);
