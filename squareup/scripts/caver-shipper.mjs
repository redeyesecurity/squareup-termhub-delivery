#!/usr/bin/env node
/**
 * Ship SquareUP's event stream into Caver (#29, SQ-15, phase 4 of ai-context#117).
 *
 * Every mutation in SquareUP is already a row: transitions, claims, comments,
 * grants, key mints, sign-in outcomes. This polls `GET /api/v1/events?since=`
 * with a READ-ONLY key and writes each batch into Caver's HELD ingest, so "who
 * claimed what when" becomes a Caver search rather than a SquareUP query, and
 * SquareUP becomes a customer-zero demo of Caver ingesting a real SaaS audit
 * trail.
 *
 * Where a record lands is not decided here. `infra/caver-config.mjs` declares
 * the index, the sourcetype and the retention window, and this asks
 * `routeFor('event')` for them (SQ-487). Before that it wrote to the shared
 * `dev_workflow` lake, which had no retention window of its own and could not
 * be given one without giving every other demo source the same.
 *
 * Designed to run every few minutes from launchd on the collector host (.133),
 * beside the other collectors. The cursor lives on disk so a restart does not
 * replay, and a stall (events exist, cursor not moving) is said out loud in
 * #main rather than sitting silent, because a silent stall is the failure that
 * matters for a tap.
 *
 *   secrets run redeye_squareup -- node scripts/caver-shipper.mjs [--once] [--dry-run]
 *   ... caver-shipper.mjs --until=140867 --state=replay-sq1753.json   # bounded refill (SQ-1753)
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { eventRecord, routeFor } from './lib/caver-collection.mjs';
import { boundBatch, replayOptions } from './lib/shipper-bound.mjs';

const args = new Set(process.argv.slice(2));
// --until=<id> --state=<name>: a bounded replay of ids up to <id> on its own
// cursor file, for refilling a gap without touching the live cursor (SQ-1753).
const REPLAY = replayOptions(process.argv.slice(2));
if (REPLAY.error) { console.error(`[shipper] ${REPLAY.error}`); process.exit(1); }
const SQ = (process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const KEY = need('SQUAREUP_KEY_CAVER_SHIPPER');
const HELD_URL = need('CAVER_HELD_URL').replace(/\/+$/, '');
const HELD_TOKEN = need('CAVER_HELD_TOKEN');
const CA_PEM = process.env.CAVER_GATEWAY_CA_PEM ?? null;
const ROUTE = routeFor('event');
const HOST = new URL(SQ).hostname;
const STATE_DIR = process.env.SQUAREUP_SHIPPER_STATE ?? join(homedir(), 'Library', 'Application Support', 'redeye');
const STATE = join(STATE_DIR, REPLAY.stateName ?? 'squareup-caver-shipper.json');
const BATCH = 500;
const STALL_MINUTES = 60;

function need(name) {
  const v = process.env[name];
  if (!v) { console.error(`[shipper] ${name} is not set`); process.exit(1); }
  return v;
}

// ---- state ------------------------------------------------------------------
mkdirSync(STATE_DIR, { recursive: true });
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { cursor: 0, shipped: 0, lastAdvance: null, stallReported: false };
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

/** One SquareUP event -> one HELD record. The shape lives in scripts/lib/caver-collection.mjs. */
const toRecord = (e) => eventRecord(e, HOST);

// ---- SquareUP: read-only poll ----------------------------------------------
async function fetchEvents(since) {
  const r = await fetch(`${SQ}/api/v1/events?since=${since}&limit=${BATCH}`, { headers: { Authorization: `Bearer ${KEY}` } });
  if (!r.ok) throw new Error(`SquareUP /events ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function tellRoom(text) {
  try {
    await fetch(`${SQ}/api/v1/chat/rooms/main/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: text }),
    });
  } catch { /* a read-only key cannot post; the stall still lands in the log */ }
}

// ---- run --------------------------------------------------------------------
let total = 0;
for (;;) {
  const page = await fetchEvents(state.cursor);
  // Unbounded, this is the page as served. Bounded, ids past --until are dropped
  // and the cursor stops at the bound, so a replay never re-ships the live range.
  const { events, cursor, done } = boundBatch(page.events, page.cursor, REPLAY.until);
  if (!events.length) break;
  if (args.has('--dry-run')) {
    console.log(`[dry-run] would ship ${events.length} events ${events[0].id}..${events[events.length - 1].id} into ${ROUTE.index} as ${ROUTE.sourcetype}`);
    console.log(JSON.stringify(toRecord(events[0]), null, 1).slice(0, 600));
    break;
  }
  // HELD takes newline-delimited JSON, many events per request.
  const body = events.map((e) => JSON.stringify(toRecord(e))).join('\n');
  const res = await heldPost(body);
  if (res.status !== 200) throw new Error(`HELD ${res.status}: ${res.body.slice(0, 200)}`);
  state.cursor = cursor;
  state.shipped += events.length;
  state.lastAdvance = new Date().toISOString();
  state.stallReported = false;
  save();
  total += events.length;
  console.log(`[shipper] shipped ${events.length} events into ${ROUTE.index}, cursor ${cursor}`);
  if (done || page.events.length < BATCH || args.has('--once')) break;
}

// ---- stall detection --------------------------------------------------------
// Nothing shipped this run is fine if nothing happened. It is NOT fine if
// events exist past the cursor and the cursor has not moved in an hour.
if (REPLAY.until == null && !total && state.lastAdvance) {
  const idleMin = (Date.now() - new Date(state.lastAdvance).getTime()) / 60000;
  const ahead = await fetchEvents(state.cursor).then((r) => r.events.length).catch(() => 0);
  if (ahead > 0 && idleMin > STALL_MINUTES && !state.stallReported) {
    const msg = `caver shipper STALLED: ${ahead}+ events past cursor ${state.cursor}, nothing shipped for ${Math.round(idleMin)} min`;
    console.error(`[shipper] ${msg}`);
    await tellRoom(msg);
    state.stallReported = true; save();
    process.exit(2);
  }
}
console.log(`[shipper] ok, ${ROUTE.index}, cursor ${state.cursor}, ${state.shipped} shipped lifetime, ${total} this run`);
