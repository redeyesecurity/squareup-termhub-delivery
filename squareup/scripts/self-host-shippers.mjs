#!/usr/bin/env node
/**
 * Self-host shippers sidecar (#247, part of SQ-994 / SQ-982).
 *
 * A self-host customer's audit trail should land in their own Caver without a
 * launchd job on somebody's laptop. This is the compose replacement for that:
 * a small always-on loop that calls caver-shipper.mjs, caver-app-shipper.mjs
 * and (when the deployment's Postgres is Supabase-hosted)
 * caver-postgres-shipper.mjs on a cadence, with per-shipper backoff, from the
 * `shippers` service in docker-compose.yml.
 *
 * Guard: every one of the three underlying scripts calls need() on
 * CAVER_HELD_URL / CAVER_HELD_TOKEN / SQUAREUP_KEY_CAVER_SHIPPER and
 * process.exit(1)s without them. Rather than crash-loop the container on a
 * default self-host install (which sets none of these), this loop checks
 * first and idles, logging why, so `docker compose up` is quiet by default
 * and a customer who wants shipping only has to fill in .env.
 *
 * caver-postgres-shipper.mjs is Supabase-only: it polls the Supabase
 * Management API's logs.all analytics endpoint, which does not exist for the
 * plain `postgres:17` container docker-compose.yml runs. It only runs here
 * when SQUAREUP_SUPABASE_PROJECT_REF and SQUAREUP_SUPABASE_ACCESS_TOKEN are
 * both set, i.e. a self-host deployment that pointed SQUAREUP_DATABASE_URL at
 * a Supabase project instead of the bundled db service.
 *
 *   node scripts/self-host-shippers.mjs [--once]
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));

// `||` not `??`: docker-compose.yml passes this through as `${VAR:-}`, which
// is an EMPTY STRING (not unset) when .env leaves it blank, and `??` only
// falls back on null/undefined. An empty string coerced through `??` alone
// would give Number('') === 0, an interval of zero: no crash, just a loop
// that never sleeps.
const INTERVAL_MS = Number(process.env.SQUAREUP_SHIPPER_INTERVAL_MS || 5 * 60 * 1000);
const MAX_BACKOFF_MULT = 8; // interval * 8 (40 min at the 5 min default) is the backoff ceiling
const HEARTBEAT = process.env.SQUAREUP_SHIPPER_HEARTBEAT ?? join(process.env.SQUAREUP_SHIPPER_STATE ?? '/app/state', 'heartbeat');

function heartbeat(status) {
  try {
    mkdirSync(dirname(HEARTBEAT), { recursive: true });
    writeFileSync(HEARTBEAT, `${new Date().toISOString()} ${status}\n`);
  } catch (err) {
    console.error(`[self-host-shippers] could not write heartbeat ${HEARTBEAT}: ${err.message}`);
  }
}

/** Ship keyed by CAVER_HELD_URL/TOKEN. Off by default: no launchd, no cron, no surprise egress. */
function heldConfigured() {
  return Boolean(process.env.CAVER_HELD_URL && process.env.CAVER_HELD_TOKEN);
}

function shipperKeyConfigured() {
  return Boolean(process.env.SQUAREUP_KEY_CAVER_SHIPPER);
}

/** SQUAREUP_SUPABASE_* set => this deployment's Postgres is Supabase, not the bundled container. */
function supabaseConfigured() {
  return Boolean(process.env.SQUAREUP_SUPABASE_PROJECT_REF && process.env.SQUAREUP_SUPABASE_ACCESS_TOKEN);
}

/**
 * CAVER_GATEWAY_CA_PEM_B64 is how this repo's own compose passes a CA around
 * (a .env cannot carry a multi-line PEM); the three shipper scripts read the
 * raw PEM as CAVER_GATEWAY_CA_PEM. Decode once here rather than make every
 * shipper script know about the base64 wrapper.
 */
function childEnv() {
  const env = { ...process.env };
  if (!env.CAVER_GATEWAY_CA_PEM && env.CAVER_GATEWAY_CA_PEM_B64) {
    try { env.CAVER_GATEWAY_CA_PEM = Buffer.from(env.CAVER_GATEWAY_CA_PEM_B64, 'base64').toString('utf8'); }
    catch { /* left unset; the shipper falls back to the system trust store */ }
  }
  return env;
}

function run(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HERE, script), '--once'], { env: childEnv(), stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (err) => { console.error(`[self-host-shippers] ${script}: ${err.message}`); resolve(1); });
  });
}

/**
 * Retention purge is not a shipper (it ships nothing, it deletes), so it is
 * not in the SHIPPERS rotation above: it gets its own gate, its own cadence,
 * and its own state file rather than being folded into `cycle()`'s
 * shipping-configured/idle branch. `retention-purge.mjs` imports
 * src/lib/retention.ts directly, which is TypeScript, so (unlike the plain
 * .mjs shipper scripts) this spawn needs --experimental-strip-types on the
 * node invocation itself, before the script path.
 */
function runNode(script, nodeArgs, scriptArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, join(HERE, script), ...scriptArgs], { env: childEnv(), stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (err) => { console.error(`[self-host-shippers] ${script}: ${err.message}`); resolve(1); });
  });
}

const SHIPPERS = [
  { name: 'event', script: 'caver-shipper.mjs' },
  { name: 'app', script: 'caver-app-shipper.mjs' },
  { name: 'postgres', script: 'caver-postgres-shipper.mjs', enabled: supabaseConfigured },
];

const state = Object.fromEntries(SHIPPERS.map((s) => [s.name, { failures: 0, nextAt: 0 }]));
let loggedPostgresSkip = false;

async function cycle() {
  const now = Date.now();
  const results = [];
  for (const s of SHIPPERS) {
    if (s.enabled && !s.enabled()) {
      if (s.name === 'postgres' && !loggedPostgresSkip) {
        console.log('[self-host-shippers] postgres: skipped, no SQUAREUP_SUPABASE_PROJECT_REF/ACCESS_TOKEN (only applies when your Postgres is Supabase-hosted)');
        loggedPostgresSkip = true;
      }
      results.push(`${s.name}=n/a`);
      continue;
    }
    const st = state[s.name];
    if (now < st.nextAt) {
      results.push(`${s.name}=backoff(${Math.round((st.nextAt - now) / 1000)}s)`);
      continue;
    }
    const code = await run(s.script);
    if (code === 0) {
      st.failures = 0;
      st.nextAt = now + INTERVAL_MS;
      results.push(`${s.name}=ok`);
    } else {
      st.failures += 1;
      const mult = Math.min(2 ** st.failures, MAX_BACKOFF_MULT);
      st.nextAt = now + INTERVAL_MS * mult;
      results.push(`${s.name}=fail(exit ${code}, retry in ${Math.round((INTERVAL_MS * mult) / 1000)}s)`);
    }
  }
  console.log(`[self-host-shippers] cycle: ${results.join(' ')}`);
  heartbeat('ok');
}

async function idle() {
  console.log('[self-host-shippers] off: set CAVER_HELD_URL/TOKEN (and SQUAREUP_KEY_CAVER_SHIPPER) to ship into Caver');
  heartbeat('off');
}

/**
 * Nightly retention purge (SQ-987 slice 2, redeye_squareup#274). Off by
 * default: `SQUAREUP_RETENTION_PURGE=1` opts a self-host deployment in.
 * Without it, this loop never calls retention-purge.mjs at all, so a
 * customer who never configured a retention policy (retention is opt-in;
 * see src/lib/retention-plan.ts) never has this loop delete a row.
 *
 * Runs once per local day, in the 03:00 hour, tracked in its own state file
 * so a 5-minute cycle does not re-run it 12 times inside that hour. A
 * failing run is not retried until tomorrow's 03:00 rather than every cycle
 * for the rest of the hour: a purge that is failing needs an operator, not a
 * tighter retry loop hammering the same error.
 */
const RETENTION_HOUR = 3;
const RETENTION_STATE = process.env.SQUAREUP_RETENTION_STATE ?? join(process.env.SQUAREUP_SHIPPER_STATE ?? '/app/state', 'retention-last-run');

function retentionEnabled() {
  return process.env.SQUAREUP_RETENTION_PURGE === '1';
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function retentionAlreadyRanToday() {
  try { return readFileSync(RETENTION_STATE, 'utf8').trim() === today(); } catch { return false; }
}

function markRetentionRanToday() {
  try {
    mkdirSync(dirname(RETENTION_STATE), { recursive: true });
    writeFileSync(RETENTION_STATE, today());
  } catch (err) {
    console.error(`[self-host-shippers] could not write retention state ${RETENTION_STATE}: ${err.message}`);
  }
}

async function runRetentionPurgeIfDue() {
  if (!retentionEnabled()) return;
  if (new Date().getHours() !== RETENTION_HOUR) return;
  if (retentionAlreadyRanToday()) return;
  console.log('[self-host-shippers] retention: running nightly purge (SQUAREUP_RETENTION_PURGE=1)');
  const code = await runNode('retention-purge.mjs', ['--experimental-strip-types']);
  console.log(`[self-host-shippers] retention: purge exit ${code}`);
  markRetentionRanToday();
}

/**
 * Queued exports (SQ-987 slice 3, redeye_squareup#280). Same on/off pattern
 * as retention purge above (SQUAREUP_EXPORTS_RUN=1, off by default: a
 * self-host deployment nobody wired an export cron into should not have
 * this loop silently start writing zips to disk), but on every cycle
 * rather than a once-a-day hour: an export only reaches `queued` because an
 * admin asked for it through POST /api/v1/exports or the Settings page and
 * is now waiting on it, unlike retention's background housekeeping.
 * scripts/exports-run.mjs imports src/lib/exports.ts directly (TypeScript),
 * same reason retention-purge.mjs needs --experimental-strip-types on the
 * node invocation itself, before the script path.
 */
function exportsRunEnabled() {
  return process.env.SQUAREUP_EXPORTS_RUN === '1';
}

async function runQueuedExportsIfEnabled() {
  if (!exportsRunEnabled()) return;
  const code = await runNode('exports-run.mjs', ['--experimental-strip-types']);
  if (code !== 0) console.error(`[self-host-shippers] exports: exports-run.mjs exit ${code}`);
}

let stop = false;
process.on('SIGTERM', () => { stop = true; });
process.on('SIGINT', () => { stop = true; });

for (;;) {
  if (heldConfigured() && shipperKeyConfigured()) await cycle();
  else await idle();
  // Independent of the Caver-shipping gate above: retention has its own
  // env gate (SQUAREUP_RETENTION_PURGE) and should run whether or not
  // Caver shipping is configured.
  await runRetentionPurgeIfDue();
  // Same independence, own env gate (SQUAREUP_EXPORTS_RUN): a queued export
  // has nothing to do with whether Caver shipping is configured either.
  await runQueuedExportsIfEnabled();
  if (args.has('--once') || stop) break;
  await new Promise((r) => setTimeout(r, INTERVAL_MS));
  if (stop) break;
}
