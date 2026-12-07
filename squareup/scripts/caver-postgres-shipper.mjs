#!/usr/bin/env node
/**
 * Ship Postgres's own logs, the Supabase side, into Caver (SQ-486, part of
 * the SQ-483 epic).
 *
 * Every application log SQ-484 raises is a request that reached the app.
 * Nothing in that stream sees a connection refused before the app runs, a
 * deadlock the app's own retry swallowed, or the pooler dropping a session:
 * those only exist in Postgres's own log, which lives on Supabase's side and
 * is reachable through the Management API's analytics `logs` endpoint,
 * not through the `pg` connection the app itself uses (SQUAREUP_DATABASE_URL
 * reaches the `squareup` schema and nothing about the server it runs on).
 *
 * Where a record lands is not decided here. `infra/caver-config.mjs` declares
 * the index, the sourcetype and the retention window, and this asks
 * `routeFor('postgres')` for them (SQ-487), same as the event shipper.
 *
 * Designed to run every few minutes from launchd on the collector host (.133),
 * beside `caver-shipper.mjs`. The cursor lives on disk so a restart does not
 * replay, and a stall (rows exist, cursor not moving) is said out loud in
 * #main rather than sitting silent, because a silent stall is the failure
 * that matters for a tap.
 *
 * There is no true "since" cursor on the Management API the way SquareUP's
 * own `/api/v1/events` has one: this polls `timestamp > cursor` and Postgres
 * log timestamps carry microsecond precision, not a strictly increasing id.
 * Two rows sharing the exact microsecond as the last one shipped are possible
 * under load, and if a batch is cut off between them, the later one is missed
 * on the next poll. Rare, and the same shape of edge case `db/022_app_logs.sql`
 * documents for its own bigserial cursor: written down rather than hidden.
 *
 *   secrets run redeye_squareup -- node scripts/caver-postgres-shipper.mjs [--once] [--dry-run]
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { postgresRecord, routeFor } from './lib/caver-collection.mjs';

const args = new Set(process.argv.slice(2));
const PROJECT_REF = need('SQUAREUP_SUPABASE_PROJECT_REF');
const ACCESS_TOKEN = need('SQUAREUP_SUPABASE_ACCESS_TOKEN');
const SQ = (process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const KEY = need('SQUAREUP_KEY_CAVER_SHIPPER');
const HELD_URL = need('CAVER_HELD_URL').replace(/\/+$/, '');
const HELD_TOKEN = need('CAVER_HELD_TOKEN');
const CA_PEM = process.env.CAVER_GATEWAY_CA_PEM ?? null;
const ROUTE = routeFor('postgres');
const HOST = new URL(SQ).hostname;
const MANAGEMENT_API = process.env.SUPABASE_MANAGEMENT_URL ?? 'https://api.supabase.com';
const STATE_DIR = process.env.SQUAREUP_SHIPPER_STATE ?? join(homedir(), 'Library', 'Application Support', 'redeye');
const STATE = join(STATE_DIR, 'squareup-caver-postgres-shipper.json');
const BATCH = 500;
/**
 * Pages per run. The logs endpoint rate-limits (429 ThrottlerException) after
 * about ten quick calls, which a catch-up from a cold cursor reaches. Steady
 * state is one page per 5-minute run; a backlog drains a few pages per run.
 */
const MAX_PAGES = 5;
const STALL_MINUTES = 60;

function need(name) {
  const v = process.env[name];
  if (!v) { console.error(`[pg-shipper] ${name} is not set`); process.exit(1); }
  return v;
}

// ---- state ------------------------------------------------------------------
// `cursor` is an ISO timestamp, not a row id: Supabase's Logs Explorer has no
// stable increasing id to page on, only `timestamp`. `null` means "everything
// the Supabase side still retains", which is bounded by Supabase's own log
// retention (hours to days on the plan this project is on), not by this state.
mkdirSync(STATE_DIR, { recursive: true });
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { cursor: null, shipped: 0, lastAdvance: null, stallReported: false };
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2));

// ---- Caver: HTTPS with the gateway's own CA, never skip-verify ---------------
const agent = new https.Agent(CA_PEM ? { ca: CA_PEM } : {});
async function heldPost(body) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${HELD_URL}/services/collector`);
    const req = https.request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname, method: 'POST', agent,
        headers: { Authorization: `Splunk ${HELD_TOKEN}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('HELD timeout')));
    req.write(body); req.end();
  });
}

/**
 * Supabase's logs endpoint (#352). `logs.all` and the per-source tables are
 * gone (410): everything is one ClickHouse `logs` table, a row's origin is its
 * `source` column, and the Postgres detail that used to sit in
 * `metadata[].parsed[]` is now flat keys in the `log_attributes` map
 * (`parsed.error_severity`, `parsed.user_name`, ...). Mapped against live rows
 * on 2026-11-12; `parsed.query`, `parsed.detail` and `parsed.hint` only appear
 * on error rows and keep the same `parsed.<name>` form.
 *
 * ClickHouse will not parse an ISO literal with `timestamp '...'`, so the
 * cursor goes through parseDateTime64BestEffort at microsecond precision.
 */
function logsQuery(since) {
  return [
    'select id, timestamp, event_message, log_attributes',
    'from logs',
    "where source = 'postgres_logs'",
    `  and timestamp > parseDateTime64BestEffort('${since}', 6)`,
    'order by timestamp asc',
    `limit ${BATCH}`,
  ].join('\n');
}

/** `2026-11-12T14:08:43.713000` (UTC, no zone) as integer microseconds. */
function toMicros(ts) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?/.exec(String(ts));
  if (!m) return NaN;
  return Date.parse(`${m[1]}Z`) * 1000 + Number((m[2] ?? '').padEnd(6, '0'));
}

/** Integer microseconds back to an ISO string that keeps all six digits. */
function microsToIso(micros) {
  const ms = Math.floor(micros / 1000);
  const frac = String(micros % 1_000_000).padStart(6, '0');
  return `${new Date(ms).toISOString().slice(0, 19)}.${frac}Z`;
}

/**
 * One row in the shape postgresRecord() reads: `timestamp` in microseconds and
 * the parsed fields lifted out of the map, so the record builder and its
 * checks did not have to change with the API.
 */
function normalise(row) {
  const a = row.log_attributes ?? {};
  return {
    id: row.id,
    timestamp: toMicros(row.timestamp),
    event_message: row.event_message,
    error_severity: a['parsed.error_severity'],
    sql_state_code: a['parsed.sql_state_code'],
    user_name: a['parsed.user_name'],
    database_name: a['parsed.database_name'],
    application_name: a['parsed.application_name'],
    query: a['parsed.query'],
    detail: a['parsed.detail'],
    hint: a['parsed.hint'],
  };
}

/** How far back a first run (no cursor) reaches: Supabase keeps about a day here. */
const FIRST_RUN_HOURS = 24;

// ---- Supabase: read-only poll of the Management API -------------------------
async function fetchLogs(since) {
  const end = new Date();
  const start = since ?? new Date(end.getTime() - FIRST_RUN_HOURS * 3600 * 1000).toISOString();
  const u = new URL(`${MANAGEMENT_API}/v1/projects/${PROJECT_REF}/analytics/endpoints/logs`);
  u.searchParams.set('sql', logsQuery(start));
  // Required: without the window the endpoint answers "Backend error".
  u.searchParams.set('iso_timestamp_start', new Date(toMicros(start.replace(/Z$/, '')) / 1000).toISOString());
  u.searchParams.set('iso_timestamp_end', end.toISOString());
  const r = await fetch(u, { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` } });
  if (!r.ok) {
    const err = new Error(`Supabase logs ${r.status}: ${(await r.text()).slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  const body = await r.json();
  if (body.error) throw new Error(`Supabase logs query: ${String(body.error).slice(0, 200)}`);
  return (body.result ?? []).map(normalise);
}

async function tellRoom(text) {
  try {
    await fetch(`${SQ}/api/v1/chat/rooms/main/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: text }),
    });
  } catch { /* a read-only key cannot post; the stall still lands in the log */ }
}

// ---- run ----------------------------------------------------------------------
let total = 0;
for (let page = 0; page < MAX_PAGES; page++) {
  let rows;
  try {
    rows = await fetchLogs(state.cursor);
  } catch (e) {
    // Rate-limited: the cursor is saved after every batch, so stop here and
    // let the next run resume. Not a failure, and not a stall either: the
    // stall check below still fires if the cursor stops moving for an hour.
    if (e.status === 429) { console.log(`[pg-shipper] rate-limited by Supabase, resuming next run`); break; }
    throw e;
  }
  if (!rows.length) break;
  if (args.has('--dry-run')) {
    console.log(`[dry-run] would ship ${rows.length} postgres log rows into ${ROUTE.index} as ${ROUTE.sourcetype}`);
    console.log(JSON.stringify(postgresRecord(rows[0], HOST), null, 1).slice(0, 600));
    break;
  }
  // HELD takes newline-delimited JSON, many records per request.
  const body = rows.map((row) => JSON.stringify(postgresRecord(row, HOST))).join('\n');
  const res = await heldPost(body);
  if (res.status !== 200) throw new Error(`HELD ${res.status}: ${res.body.slice(0, 200)}`);
  const last = rows[rows.length - 1];
  state.cursor = microsToIso(last.timestamp);
  state.shipped += rows.length;
  state.lastAdvance = new Date().toISOString();
  state.stallReported = false;
  save();
  total += rows.length;
  console.log(`[pg-shipper] shipped ${rows.length} postgres log rows into ${ROUTE.index}, cursor ${state.cursor}`);
  if (rows.length < BATCH || args.has('--once')) break;
}

// ---- stall detection ----------------------------------------------------------
// Nothing shipped this run is fine if nothing happened: a quiet database is a
// quiet log. It is NOT fine if rows exist past the cursor and the cursor has
// not moved in an hour, because that is the collector or the token, not the
// database, and it looks identical to "nothing happened" from the outside.
if (!total && state.lastAdvance) {
  const idleMin = (Date.now() - new Date(state.lastAdvance).getTime()) / 60000;
  const ahead = await fetchLogs(state.cursor).then((rows) => rows.length).catch(() => 0);
  if (ahead > 0 && idleMin > STALL_MINUTES && !state.stallReported) {
    const msg = `caver postgres shipper STALLED: ${ahead}+ rows past cursor ${state.cursor}, nothing shipped for ${Math.round(idleMin)} min`;
    console.error(`[pg-shipper] ${msg}`);
    await tellRoom(msg);
    state.stallReported = true; save();
    process.exit(2);
  }
}
console.log(`[pg-shipper] ok, ${ROUTE.index}, cursor ${state.cursor}, ${state.shipped} shipped lifetime, ${total} this run`);
