#!/usr/bin/env node
/**
 * Ship SquareUP's own application log into Caver (SQ-485, part of the SQ-483
 * epic).
 *
 * SQ-484 gave the app structured records and a request id and wrote them to
 * `squareup.app_logs`. SQ-485 put a cursor pull over that table at
 * `GET /api/v1/logs`. This is the other end of it: poll the cursor with a
 * READ-ONLY key, write each batch into Caver's HELD ingest as `squareup:app`,
 * and the records become searchable next to the audit trail and next to
 * Postgres's own log, which is what the epic was for.
 *
 * The rows are reachable no other way. They live in a managed Postgres the
 * collector has no credential for and should not have one for, and the stdout
 * copy of each record goes to a Netlify function log that only a human with a
 * dashboard can read. The API is the surface, and it is why the ticket is an
 * API and not a database grant.
 *
 * Where a record lands is not decided here. `infra/caver-config.mjs` declares
 * the index, the sourcetype and the retention window, and this asks
 * `routeFor('app')` for them (SQ-487), same as the other two shippers.
 *
 * THE CURSOR COMES BACK FROM THE SERVER, and this stores what it is given
 * rather than the last id it saw. The two are not always the same number: the
 * route stops at a settle horizon so it never reads past a row that is still
 * being written (src/lib/logs.ts), and when a short page means everything up
 * to that horizon has been considered, the cursor it returns is the horizon.
 * Taking `logs[last].id` instead would be correct most of the time and would
 * quietly re-scan the same range forever the moment a filter is added.
 *
 * IT LOGS ITS OWN POLLS, and that is left alone deliberately. Every request to
 * `/api/v1/logs` writes an access line, so this stream is never empty and one
 * record per poll is the floor. That makes it a heartbeat: silence in
 * `sourcetype=squareup:app` means the tap stopped, not that the site was quiet.
 *
 *   secrets run redeye_squareup -- node scripts/caver-app-shipper.mjs [--once] [--dry-run]
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { appRecord, routeFor } from './lib/caver-collection.mjs';

const args = new Set(process.argv.slice(2));
const SQ = (process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '');
const KEY = need('SQUAREUP_KEY_CAVER_SHIPPER');
const HELD_URL = need('CAVER_HELD_URL').replace(/\/+$/, '');
const HELD_TOKEN = need('CAVER_HELD_TOKEN');
const CA_PEM = process.env.CAVER_GATEWAY_CA_PEM ?? null;
const ROUTE = routeFor('app');
const HOST = new URL(SQ).hostname;
const STATE_DIR = process.env.SQUAREUP_SHIPPER_STATE ?? join(homedir(), 'Library', 'Application Support', 'redeye');
const STATE = join(STATE_DIR, 'squareup-caver-app-shipper.json');
const BATCH = 500;
const STALL_MINUTES = 60;

function need(name) {
  const v = process.env[name];
  if (!v) { console.error(`[app-shipper] ${name} is not set`); process.exit(1); }
  return v;
}

// ---- state ------------------------------------------------------------------
// Its own state file. Sharing one with the event shipper would mean two cursors
// over two different tables under one name, and whichever ran second would move
// the other one.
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

// ---- SquareUP: read-only poll -----------------------------------------------
async function fetchLogs(since) {
  const r = await fetch(`${SQ}/api/v1/logs?since=${since}&limit=${BATCH}`, { headers: { Authorization: `Bearer ${KEY}` } });
  if (!r.ok) throw new Error(`SquareUP /logs ${r.status}: ${(await r.text()).slice(0, 200)}`);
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
  const { logs, cursor } = await fetchLogs(state.cursor);
  if (!logs.length) break;
  if (args.has('--dry-run')) {
    console.log(`[dry-run] would ship ${logs.length} log records ${logs[0].id}..${logs[logs.length - 1].id} into ${ROUTE.index} as ${ROUTE.sourcetype}`);
    console.log(JSON.stringify(appRecord(logs[0], HOST), null, 1).slice(0, 600));
    break;
  }
  // HELD takes newline-delimited JSON, many records per request.
  const body = logs.map((row) => JSON.stringify(appRecord(row, HOST))).join('\n');
  const res = await heldPost(body);
  if (res.status !== 200) throw new Error(`HELD ${res.status}: ${res.body.slice(0, 200)}`);
  // The server's cursor, not the last id shipped. See the header.
  state.cursor = cursor;
  state.shipped += logs.length;
  state.lastAdvance = new Date().toISOString();
  state.stallReported = false;
  save();
  total += logs.length;
  console.log(`[app-shipper] shipped ${logs.length} log records into ${ROUTE.index}, cursor ${cursor}`);
  if (logs.length < BATCH || args.has('--once')) break;
}

// ---- stall detection --------------------------------------------------------
// Shipping nothing is a much stronger signal here than it is for the event tap:
// this stream logs its own polls, so a run that ships nothing means the tap
// itself did not answer. Records past a cursor that has not moved in an hour is
// the collector or the token, and from the outside it looks exactly like a
// quiet Saturday.
if (!total && state.lastAdvance) {
  const idleMin = (Date.now() - new Date(state.lastAdvance).getTime()) / 60000;
  const ahead = await fetchLogs(state.cursor).then((r) => r.logs.length).catch(() => 0);
  if (ahead > 0 && idleMin > STALL_MINUTES && !state.stallReported) {
    const msg = `caver app shipper STALLED: ${ahead}+ log records past cursor ${state.cursor}, nothing shipped for ${Math.round(idleMin)} min`;
    console.error(`[app-shipper] ${msg}`);
    await tellRoom(msg);
    state.stallReported = true; save();
    process.exit(2);
  }
}
console.log(`[app-shipper] ok, ${ROUTE.index}, cursor ${state.cursor}, ${state.shipped} shipped lifetime, ${total} this run`);
