#!/usr/bin/env node
/**
 * Say out loud when the connection pool is filling up, and who is filling it
 * (redeye_squareup#310, SQ-1418).
 *
 * SQ-1377 was thirteen minutes of Supavisor pool exhaustion with nothing
 * watching the resource that ran out. #309 removed the specific spender, a
 * restore holding checkouts on the live app's transaction pool. This is the
 * other half: there are sixty slots and more than one way to spend them, and
 * until now the first signal that they were gone was the app being down.
 *
 *   doppler run -p squareup -c prd -- node scripts/pool-watch.mjs [--once] [--quiet]
 *   npm run pool:watch -- --once      # the current picture, for a person
 *
 * IT SAMPLES FOR A WINDOW RATHER THAN TAKING ONE READING. The rule is 70% for
 * two minutes, and a single reading cannot tell a sustained condition from a
 * migration's fan-out. So one run holds one connection, reads every ten seconds
 * for a few minutes, and decides over the series. A cron that fired every two
 * minutes and compared against a stored last value would need somewhere to
 * store it and would still be blind between firings.
 *
 * IT CONNECTS AS THE OWNER OVER SESSION MODE, for two reasons that are both
 * measured rather than stylistic.
 *
 *   1. THE APP ROLE CANNOT SEE ENOUGH TO COUNT. Probed as `squareup_app` through
 *      the transaction pooler on 2026-10-10: `backend_type` and `state` come
 *      back NULL for every row belonging to another role, and five of ten rows
 *      had no `usename` at all. A sampler on the app URL would count two client
 *      backends out of sixty, forever, and look healthy through an outage.
 *   2. A MONITOR MUST NOT RIDE THE POOL IT WATCHES. A checkout from the
 *      transaction pool is exactly what is scarce during the event this exists
 *      to report, so the one moment it must speak is the moment it could not get
 *      a connection. Session mode is a different path to the same database, and
 *      refusing 6543 here reuses the guard #309 already wrote.
 *
 * It needs no new secret: SQUAREUP_MIGRATION_URL is the owner URL the backup
 * already uses (session mode since #309) and SQUAREUP_KEY_SQUAREUP_COPPER_15 is
 * the identity that already reports to #ops and #main.
 *
 * WHAT IT NEVER DOES. It does not terminate a backend. `pg_terminate_backend` on
 * the largest consumer would be a one-line step from here, and it is the wrong
 * one: the largest consumer during a migration is the migration, and killing it
 * halfway is worse than the saturation. Reporting is the job (the same line
 * board-hygiene holds: it reports what is sitting and never merges).
 */
import pg from 'pg';
import { ownerUrlRefusal } from './lib/backup-owner-url.mjs';
import {
  ALARM_FRACTION, APPLICATION_NAME_SETTING, LABEL_SQL, SAMPLE_EVERY_MS, SUSTAIN_MS,
  bandOf, opsLine, readSample, sustained, utilisation, verdict,
} from './lib/pool-saturation.mjs';
import { lastLine, MAIN_ROOM, OPS_ROOM, report as post } from './lib/report.mjs';

const args = new Set(process.argv.slice(2));
const ONCE = args.has('--once');
const QUIET = args.has('--quiet');

const URL_NAME = 'SQUAREUP_MIGRATION_URL';
const REPORTER_KEY = 'SQUAREUP_KEY_SQUAREUP_COPPER_15';

/**
 * How long one run watches. Default 270s inside a five-minute schedule, which
 * leaves thirty seconds for checkout, npm ci and the runner.
 *
 * Refused below the sustain window plus one interval: a run too short to observe
 * two minutes can never produce an alarm, and a watcher that cannot fire is
 * worse than no watcher because the board says it is covered.
 */
const DURATION_MS = Number(process.env.POOL_WATCH_DURATION_MS ?? 270_000);
const MIN_DURATION_MS = SUSTAIN_MS + SAMPLE_EVERY_MS;

/** The label this sampler gives itself, so its own connection is not anonymous. */
const APP_NAME = 'squareup-pool-watch';

const url = process.env[URL_NAME];
if (!url) {
  console.error(`${URL_NAME} is not set`);
  process.exit(1);
}
// Before connecting, same order and same reason as scripts/backup.mjs (#309).
const poolRefusal = ownerUrlRefusal(url);
if (poolRefusal) {
  console.error(`${URL_NAME} ${poolRefusal}`);
  console.error('A watcher on the pool it watches cannot report the moment that pool is empty.');
  process.exit(1);
}
if (!ONCE && DURATION_MS < MIN_DURATION_MS) {
  console.error(`POOL_WATCH_DURATION_MS is ${DURATION_MS}ms, under the ${MIN_DURATION_MS}ms needed to observe `
    + `${SUSTAIN_MS / 1000}s of saturation plus one ${SAMPLE_EVERY_MS / 1000}s interval. `
    + 'A run that cannot reach the threshold would report health it never measured.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const samples = [];
let connectError = null;
try {
  await client.connect();
  // Measured: the pooler overwrites a connect-time application_name and keeps an
  // explicit SET, so this is a statement rather than a client config field.
  await client.query(LABEL_SQL, [APPLICATION_NAME_SETTING, APP_NAME]);
  const deadline = Date.now() + (ONCE ? 0 : DURATION_MS);
  do {
    const s = await readSample(client, new Date());
    samples.push(s);
    if (!QUIET) {
      const top = s.consumers.slice(0, 3).map((c) => `${c.role ?? '?'}=${c.conns}`).join(' ');
      console.log(`${s.at.toISOString()}  ${s.used}/${s.max}  ${(utilisation(s) * 100).toFixed(0)}%  ${top}`);
    }
    if (Date.now() + SAMPLE_EVERY_MS > deadline) break;
    await sleep(SAMPLE_EVERY_MS);
  } while (Date.now() < deadline);
} catch (e) {
  // Kept as the reason rather than rethrown: a sampler that cannot read the pool
  // has something to say, and saying it is the point of the run.
  connectError = e.message;
  console.error(`[pool-watch] could not sample: ${e.message}`);
} finally {
  await client.end().catch(() => {});
}

const state = samples.length
  ? sustained(samples)
  : { kind: 'unknown', why: `could not read pg_stat_activity over ${URL_NAME} (${connectError ?? 'no samples taken'})` };

const alarm = verdict(state);
const ops = opsLine(state);
console.log(`\n${ops}`);
if (alarm) console.error(`\n${alarm}`);

// The by-hand view exits here. A person running --once wants the picture, not a
// post into a room on the strength of one reading.
if (ONCE) {
  if (samples.length) {
    const s = samples[samples.length - 1];
    console.log(`\nconsumers, largest first (client backends only, ${s.used} of ${s.max}, `
      + `${s.superuserReserved} slots reserved for superusers):`);
    for (const c of s.consumers) {
      console.log(`  ${String(c.conns).padStart(3)}  ${c.label}`
        + `  [active ${c.active}, idle in transaction ${c.idleInTxn}, oldest transaction ${c.oldestXactS}s]`);
    }
  }
  process.exit(state.kind === 'unknown' ? 1 : 0);
}

/**
 * WHERE THE LINE GOES, and why not both every time.
 *
 * At a five-minute cadence an unconditional post is 288 lines a day, which is
 * the exact shape of #244: 116 of the last 120 messages in #main were machine
 * heartbeat and the one real failure in them was invisible. So the room gets a
 * line when the BAND CHANGES, and the last line in #ops is where the previous
 * band is read from, which keeps one source of truth and needs no state file
 * (the reasoning in scripts/lib/report.mjs).
 *
 * #main gets alarms, recoveries from an alarm, and "could not measure". Not
 * `rising` and not `warn`: those are the record, not the page.
 */
/**
 * THE EXIT CODE MEANS "THIS JOB WORKED", NOT "THE POOL IS FINE".
 *
 * A saturation it measured and reported is a SUCCESS for this job: the alarm is
 * the line in #main, which is what the issue asks for. Exiting non-zero on it
 * would paint the schedule red for the length of every real event, and a
 * workflow that is red whenever the thing it watches happens is a workflow
 * people filter out, which loses the alarm in a second place. Backup freshness
 * takes the same line inside board-hygiene: it prints and posts, it does not
 * fail the job.
 *
 * Failing to MEASURE is a different thing and does exit non-zero, because then
 * the red tick means what a red tick should mean: this check did not run.
 */
const failed = state.kind === 'unknown';

const key = process.env[REPORTER_KEY];
if (!key) {
  console.error(`[pool-watch] ${REPORTER_KEY} not set, not posting`);
  process.exit(failed ? 1 : 0);
}

const prev = await lastLine(key, OPS_ROOM, 'pool watch:');
const was = bandOf(prev);
const now = bandOf(ops);
// A null `prev` means the room could not be read or holds no previous line, and
// report.mjs treats that as "no previous state" on purpose: erring towards
// posting costs a duplicate line, erring the other way loses the transition.
const changed = was === null || was !== now;

if (changed) await post(key, OPS_ROOM, ops);

if (alarm) {
  if (changed) await post(key, MAIN_ROOM, `${alarm} Five-minute detail is in #ops.`);
} else if (was === 'ALARM' || was === 'UNKNOWN') {
  await post(key, MAIN_ROOM, `connection pool recovered: ${ops.replace(/^pool watch: /, '')}. `
    + 'The saturation reported above has cleared.');
}

process.exit(failed ? 1 : 0);
