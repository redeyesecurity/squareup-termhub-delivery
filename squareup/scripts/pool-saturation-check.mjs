#!/usr/bin/env node
/**
 * The decisions in scripts/lib/pool-saturation.mjs, asserted with no database,
 * no clock and no network (redeye_squareup#310, SQ-1418).
 *
 *   node scripts/pool-saturation-check.mjs
 *
 * Every case here is a way this alarm could be worse than no alarm at all, and
 * the first three are not hypothetical: they are what the live database actually
 * returned on 2026-10-10, pinned so a later edit has to argue with the
 * measurement rather than with a guess.
 *
 * The fixture numbers come from that probe (max_connections 60,
 * superuser_reserved_connections 3, ten client backends of eighteen
 * pg_stat_activity rows, application_name `Supavisor` for everything through the
 * pooler). A check whose fixture invents the interface under test cannot fail in
 * the direction that matters.
 */
import { readFileSync } from 'node:fs';
import {
  ALARM_FRACTION, CONSUMER_BY_ROLE, LABEL_SQL, SAMPLE_EVERY_MS, SAMPLE_SQL, SUSTAIN_MS, WARN_FRACTION,
  bandOf, consumerLabel, labelConnection, opsLine, readSample, sustained, usableHeadroom, utilisation, verdict,
} from './lib/pool-saturation.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const t0 = new Date('2026-10-10T20:00:00Z');
const at = (s) => new Date(t0.getTime() + s * 1000);

/** A sample with `used` of 60, and a consumer breakdown that adds up to it. */
const sampleAt = (s, used, consumers = [{ role: 'postgres', app: 'Supavisor', conns: used }]) => ({
  at: at(s),
  used,
  max: 60,
  superuserReserved: 3,
  consumers: consumers.map((c) => ({
    role: c.role, app: c.app, label: consumerLabel(c.role, c.app),
    conns: c.conns, active: c.active ?? c.conns, idleInTxn: c.idleInTxn ?? 0,
    oldestXactS: c.oldestXactS ?? 0, oldestStateS: c.oldestStateS ?? 0,
  })),
});

console.log('\n  the three things the live probe changed (and would otherwise be wrong)');

// 1. Background workers are in pg_stat_activity and do not consume
// max_connections. The measured spread was eighteen rows for ten client
// backends: counting rows reads 30% where the truth is 17%. Both the total and
// the breakdown must carry the filter, or the parts will not sum to the whole.
check('the total counts client backends only, not every pg_stat_activity row',
  /count\(\*\)\s*from s where backend_type = 'client backend'/.test(SAMPLE_SQL));
check('the consumer breakdown carries the same filter, so the parts sum to the total',
  (SAMPLE_SQL.match(/backend_type = 'client backend'/g) ?? []).length >= 2);
check('one round trip, so the total and the breakdown describe one instant',
  (SAMPLE_SQL.match(/\bfrom pg_stat_activity\b/g) ?? []).length === 1);

// 2. application_name is `Supavisor` for everything arriving through the pooler,
// so it cannot be the attribution key. Keying on it would report that Supavisor
// holds all sixty connections, which is true and useless, and is the exact
// opposite of what criterion two of #310 asks for.
check('a pooler-set application_name falls back to the role',
  consumerLabel('squareup_app', 'Supavisor').startsWith('squareup_app'));
check("and names what that role is, rather than leaving the reader a username",
  consumerLabel('squareup_app', 'Supavisor').includes(CONSUMER_BY_ROLE.squareup_app));
check("Supavisor's auth_query name is generic too, not a self-set label",
  consumerLabel('pgbouncer', 'Supavisor (auth_query)').startsWith('pgbouncer ('));
check('an empty application_name falls back to the role',
  consumerLabel('authenticator', '').includes('PostgREST'));

// 3. An explicit SET after connect DOES stick, and is the only thing that does.
// So the label is a statement. A client-config field would be swallowed by the
// pooler and every owner connection would stay anonymous, which is the quiet
// version of this whole feature not working.
check('the label is a statement to run, not a connection parameter',
  /^select set_config\(/.test(LABEL_SQL));

console.log('\n  attribution, which is criterion two');

// A job that went to the trouble of naming itself is telling you the thing the
// role cannot: squareup-backup and squareup-migrate are both `postgres`.
check('a self-set application_name wins over the role',
  consumerLabel('postgres', 'squareup-backup').startsWith('squareup-backup'));
check('and still carries the role, because the role is how the slot is budgeted',
  consumerLabel('postgres', 'squareup-backup').includes('role postgres'));
// The owner role is the SQ-1377 consumer and must not read as the app.
check('the owner role is described as backup/migration/restore, not as the app',
  /backup|migration|restore/.test(consumerLabel('postgres', 'Supavisor')));
check("the app's own pool is described as the app's pool",
  consumerLabel('squareup_app', 'Supavisor').includes("app's own"));
// A consumer nobody has seen before is itself worth seeing. Inventing a category
// for it would hide the interesting case.
check('an unrecognised role says so rather than being given a category',
  consumerLabel('somebody_new', 'Supavisor').includes('unrecognised'));
check('a null role does not crash the line', typeof consumerLabel(null, null) === 'string');

console.log('\n  sustained, which is criterion one');

// The measured resting state. Ten of sixty is 17%, and an alarm that fires here
// is an alarm that gets muted in a week.
const resting = Array.from({ length: 28 }, (_, i) => sampleAt(i * 10, 10));
check('the measured resting state (10 of 60) is silent', sustained(resting).kind === 'ok');
check('and produces no line at all', verdict(sustained(resting)) === null);

// 70% of 60 is 42. Held for the full window, this is the alarm the issue asks for.
const saturated = Array.from({ length: 28 }, (_, i) => sampleAt(i * 10, 44));
check('44 of 60 held across the window alarms', sustained(saturated).kind === 'alarm');

// THE CASE THAT MUST NOT COLLAPSE EITHER WAY. Above threshold for forty seconds
// is not yet sustained, and it is not health. Calling it `ok` hides the start of
// every real event; calling it `alarm` fires early and the threshold gets
// widened until it never fires.
const rising = [sampleAt(0, 10), sampleAt(10, 44), sampleAt(20, 44), sampleAt(30, 44), sampleAt(40, 44)];
check('forty seconds above threshold is `rising`, not an alarm', sustained(rising).kind === 'rising');
check('and `rising` does not page anybody', verdict(sustained(rising)) === null);
check('but it is not reported as ok either', opsLine(sustained(rising)).includes('rising'));

// A dip below the threshold resets the run. Otherwise a spike at 10:00 and
// another at 14:00 would add up to a four-minute "sustained" event that never
// happened.
const dipped = [sampleAt(0, 44), sampleAt(10, 44), sampleAt(20, 20), sampleAt(130, 44), sampleAt(140, 44)];
check('a dip below the threshold resets the run', sustained(dipped).kind === 'rising');

// THE SPAN IS MEASURED, NOT THE SAMPLE COUNT. Thirteen samples are two minutes
// at ten seconds apart and thirteen seconds at one second apart, so a sampler
// that fell behind or ran hot would alarm at the wrong time.
const fast = Array.from({ length: 30 }, (_, i) => sampleAt(i * 1, 44));
check('thirty samples covering thirty seconds do not alarm', sustained(fast).kind === 'rising');
const slow = [sampleAt(0, 44), sampleAt(60, 44), sampleAt(120, 44)];
check('three samples covering two minutes do alarm', sustained(slow).kind === 'alarm');

// A run that reaches the first sample means we never saw it start, so the span
// is a floor. The line must not claim a duration it did not observe.
check('a run with no observed start is reported as "at least"', sustained(saturated).atLeast === true);
check('the line says so', /at least/.test(verdict(sustained(saturated))));
check('a run with an observed start is not hedged', sustained(
  [sampleAt(0, 10), ...Array.from({ length: 20 }, (_, i) => sampleAt((i + 1) * 10, 44))],
).atLeast === false);

// Exactly at the threshold is over it. 42 of 60 is 70.0%, and a strict
// comparison here would mean the documented threshold never fires.
const exact = Array.from({ length: 20 }, (_, i) => sampleAt(i * 10, 42));
check('exactly 70% counts as over the threshold', sustained(exact).kind === 'alarm');
const under = Array.from({ length: 20 }, (_, i) => sampleAt(i * 10, 41));
check('one connection under it does not', sustained(under).kind === 'ok');

console.log('\n  what the line says, which is criterion three');

const line = verdict(sustained(saturated));
check('the percentage is in the line', /73%/.test(line));
check('the raw counts are in the line, not just a percentage', /44 of 60/.test(line));
check('the threshold it crossed is named', /70%/.test(line));
check('the consumer is named', /postgres/.test(line));
check('the headroom is against the budget a non-superuser role actually has',
  line.includes('of the 57 a non-superuser role may take'));
check('the reserved slots are explained rather than silently subtracted', /3 are reserved/.test(line));
check('it says what happens at exhaustion', /ECHECKOUTTIMEOUT/.test(line));
check('it points at the incident and the issue', /SQ-1377/.test(line) && /#310/.test(line));

// Largest first, because "the pool is full" with the wrong consumer named sends
// somebody to read the wrong logs.
const mixed = Array.from({ length: 20 }, (_, i) => sampleAt(i * 10, 44, [
  { role: 'squareup_app', app: 'Supavisor', conns: 12 },
  { role: 'postgres', app: 'squareup-backup', conns: 29, idleInTxn: 2, oldestXactS: 190 },
  { role: 'authenticator', app: 'postgrest', conns: 3 },
]));
const mixedLine = verdict(sustained(mixed));
check('the largest consumer is named first', mixedLine.indexOf('squareup-backup') < mixedLine.indexOf('squareup_app'));
check('idle in transaction is called out, since it holds a slot while doing nothing',
  /idle in transaction/.test(mixedLine));
check('a long-held transaction is called out with its age', /oldest transaction 190s/.test(mixedLine));
check('a short transaction age is not noise in the line',
  !/oldest transaction/.test(verdict(sustained(saturated))));

console.log('\n  "could not measure" is not "fine"');

// The most important distinction in the file. During an exhaustion event the
// reason the sampler cannot connect may be that there is no slot left for it,
// so reporting that as health is reporting the outage as health.
const unknown = verdict({ kind: 'unknown', why: 'could not read pg_stat_activity' });
check('an unreadable pool raises', typeof unknown === 'string' && unknown.includes('UNKNOWN'));
check('and explicitly refuses to be read as health', unknown.includes('not a report that the pool is healthy'));
check('and names the possibility that the failure IS the symptom',
  unknown.includes('running out of connections is one reason a connection fails'));
check('it never claims a utilisation it did not measure', !/%/.test(unknown));
check('no samples at all is unknown, not zero usage', sustained([]).kind === 'unknown');

console.log('\n  arithmetic that must not produce NaN into a chat room');

check('an unreadable max_connections is 0%, not NaN',
  utilisation({ used: 10, max: 0 }) === 0);
check('a missing sample is 0%, not a crash', utilisation(undefined) === 0);
check('headroom subtracts the superuser reservation',
  usableHeadroom({ used: 44, max: 60, superuserReserved: 3 }) === 13);
check('headroom never goes negative',
  usableHeadroom({ used: 60, max: 60, superuserReserved: 3 }) === 0);

console.log('\n  the bands, and the change detector that keeps #main readable');

check('ok at rest', bandOf(opsLine(sustained(resting))) === 'ok');
check('warn at half the budget', bandOf(opsLine(sustained(
  Array.from({ length: 20 }, (_, i) => sampleAt(i * 10, 31)),
))) === 'warn');
check('ALARM when sustained', bandOf(opsLine(sustained(saturated))) === 'ALARM');
check('UNKNOWN when unmeasured', bandOf(opsLine({ kind: 'unknown', why: 'x' })) === 'UNKNOWN');
check('the ops line carries the peak so the record is readable',
  /peak 44\/60 \(73%\)/.test(opsLine(sustained(saturated))));
check('a line with no band yields null rather than a wrong band', bandOf('something else') === null);

console.log('\n  the thresholds are decisions, pinned so an edit is one too');

check('the fraction is 70%, the issue\'s starting point', ALARM_FRACTION === 0.70);
check('the window is two minutes', SUSTAIN_MS === 120_000);
check('the cadence gives the window thirteen samples, not three', SAMPLE_EVERY_MS === 10_000);
check('the warn band is half the budget', WARN_FRACTION === 0.50);
check('the sustain window needs more than one sample to be observable', SUSTAIN_MS > SAMPLE_EVERY_MS);

console.log('\n  readSample shapes and sorts what the SQL returns');

// The lister the SQL talks to, adapted to a literal row, so the shaping is
// asserted without a database. jsonb_agg over an ordered subquery is not
// promised to preserve order, which is how the largest consumer ends up second.
const fakeClient = {
  query: async () => ({
    rows: [{
      used: 10,
      max_connections: 60,
      superuser_reserved: 3,
      consumers: [
        { role: 'supabase_admin', app: 'postgres_exporter', conns: 1, active: 0, idle_in_txn: 0, oldest_xact_s: 0, oldest_state_s: 36 },
        { role: 'authenticator', app: 'postgrest', conns: 3, active: 0, idle_in_txn: 0, oldest_xact_s: 0, oldest_state_s: 543281 },
        { role: 'squareup_app', app: 'Supavisor', conns: 2, active: 0, idle_in_txn: 0, oldest_xact_s: 0, oldest_state_s: 84 },
      ],
    }],
  }),
};
const shaped = await readSample(fakeClient, t0);
check('the consumers come back sorted largest first regardless of SQL order',
  shaped.consumers.map((c) => c.conns).join(',') === '3,2,1');
check('the measured resting shape reads as 10 of 60', shaped.used === 10 && shaped.max === 60);
check('the superuser reservation is carried through', shaped.superuserReserved === 3);
check('every consumer arrives with a human label', shaped.consumers.every((c) => typeof c.label === 'string' && c.label.length > 0));

// A row with nulls where numbers were expected must not put NaN in a chat line.
const nullish = await readSample({
  query: async () => ({ rows: [{ used: null, max_connections: null, superuser_reserved: null, consumers: null }] }),
}, t0);
check('null counts become zero rather than NaN',
  nullish.used === 0 && nullish.max === 0 && nullish.consumers.length === 0);

console.log('\n  the watcher itself');

const watch = readFileSync('scripts/pool-watch.mjs', 'utf8');

// Measured: the app role sees backend_type NULL for other roles, and a watcher
// on the transaction pool cannot get a checkout during the event it exists to
// report. Both say owner over session mode, and #309 already wrote the guard.
const refusalAt = watch.indexOf('ownerUrlRefusal(url)');
const firstConnect = Math.min(...['new pg.Client', 'client.connect('].map((s) => watch.indexOf(s)).filter((i) => i >= 0));
check('pool-watch refuses the transaction pool', refusalAt >= 0);
check('and refuses BEFORE it connects', refusalAt >= 0 && refusalAt < firstConnect,
  `(refusal at ${refusalAt}, first connect at ${firstConnect})`);
check('it samples over the owner URL, not the app URL',
  watch.includes('SQUAREUP_MIGRATION_URL') && !watch.includes('SQUAREUP_DATABASE_URL'));

// A run shorter than the sustain window can never alarm. A watcher that cannot
// fire is worse than none, because the board records the resource as covered.
check('a run too short to observe the window is refused',
  watch.includes('MIN_DURATION_MS') && /DURATION_MS < MIN_DURATION_MS/.test(watch));

// It labels itself, so its own held connection is not one of the anonymous ones
// it would otherwise report.
check('the watcher names its own connection', watch.includes('squareup-pool-watch') && watch.includes('LABEL_SQL'));

// THE LINE THIS MUST NEVER CROSS. Terminating the largest consumer is one line
// from here and it is the wrong one: during a migration the largest consumer is
// the migration, and killing it halfway is worse than the saturation.
//
// Scanned with the comments STRIPPED, because the header names
// pg_terminate_backend in order to rule it out. A scan over the raw file would
// fail on the prose that documents the boundary, and the obvious way to get it
// green again is to delete the explanation, which is the worst of the three
// outcomes available.
const code = watch.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
check('the watcher never terminates or cancels a backend',
  !/pg_terminate_backend|pg_cancel_backend/.test(code));
check('and the scan actually had code left to look at', code.includes('readSample') && code.length > 1000);

console.log('\n  the owner-mode jobs stop being anonymous');

// Criterion two of #310 names these two consumers specifically: "so a backup or
// migration saturating the pool is attributable rather than anonymous". Through
// the pooler both are `postgres` and so is a restore drill and a psql prompt, so
// without a self-set label the alarm can name the role and nothing more.
const backup = readFileSync('scripts/backup.mjs', 'utf8');
const migrate = readFileSync('scripts/migrate.mjs', 'utf8');
check('the backup dump connection names itself', backup.includes("'squareup-backup-dump'"));
// The verify connection that emptied the pool in #309 no longer touches the
// pooler at all: it goes to a loopback scratch Postgres (SQ-1608), and the only
// owner-mode connection left in backup.mjs is the dump's.
check('the verify connection is not labelled, because it is not a pooler connection (SQ-1608)',
  !backup.includes("'squareup-backup-verify'") && backup.includes('assertVerifyTarget('));
check('the migration names itself', migrate.includes("'squareup-migrate'"));
check('both label through labelConnection rather than a client config field',
  backup.includes('labelConnection(') && migrate.includes('labelConnection('));

// A label is cosmetic and a backup is not. If the SET ever fails, the backup
// must continue: a run that died because it could not name itself has inverted
// the priority report.mjs already settled for a failed chat post.
check('labelling never throws, so a cosmetic SET cannot fail a backup',
  await labelConnection({ query: async () => { throw new Error('nope'); } }, 'x') === false);
check('and reports success when it worked',
  await labelConnection({ query: async () => ({ rows: [] }) }, 'x') === true);

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall pool saturation checks passed');
process.exit(failures ? 1 : 0);
