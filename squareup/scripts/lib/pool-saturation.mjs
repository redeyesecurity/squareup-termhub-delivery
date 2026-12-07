/**
 * Is the connection pool filling up, and who is filling it? (redeye_squareup#310, SQ-1418)
 *
 * WHAT ACTUALLY RAN OUT. SQ-1377 was read at first as a storage problem, on the
 * belief that the database was near a 500MB free-tier cap. Measured, that was
 * wrong twice: the org is on the pro plan (8GB ceiling) and the database is
 * 524MB, 6.39% of it. The resource that ran out was connections. `max_connections`
 * is 60, the outage showed thirteen minutes of Supavisor pool exhaustion
 * (`ECHECKOUTTIMEOUT`, `Authentication timeout after 15000ms`), and #309 found
 * the specific spender: a restore holding checkouts on the same transaction-mode
 * pool as the live app.
 *
 * #309 is the prevention half and it has landed. This is the detection half.
 * Neither replaces the other: #309 removes one way to empty the pool, and there
 * are sixty slots and more than one way to spend them.
 *
 * THREE THINGS HERE WERE MEASURED, NOT ASSUMED, and each of them would have made
 * a confident useless alarm. Probed against the live database on 2026-10-10:
 *
 *  1. `count(*) from pg_stat_activity` IS NOT CONNECTION USAGE. Eighteen rows
 *     came back, of which eight were background workers: walwriter,
 *     checkpointer, archiver, background writer, autovacuum launcher, logical
 *     replication launcher, and the pg_cron and pg_net workers. Those do not
 *     consume `max_connections` slots, they come out of `max_worker_processes`.
 *     Counting them reads 30% at rest where the truth is 17%, which puts the
 *     resting baseline thirteen points closer to the threshold for no reason and
 *     makes every number in the alarm wrong.
 *
 *  2. `application_name` IS `Supavisor` FOR EVERYTHING THROUGH THE POOLER, so it
 *     cannot be the attribution key. A connection opened with PGAPPNAME set came
 *     back as `Supavisor`: the pooler overwrites the connect-time parameter. An
 *     alarm keyed on `application_name` would report that Supavisor is using all
 *     sixty connections, which is both true and useless, and criterion two of
 *     the issue asks for exactly the opposite. So attribution keys on `usename`,
 *     which the pooler does not touch, and `application_name` is used only when
 *     a consumer has gone out of its way to set one (see `consumerLabel`).
 *
 *  3. AN EXPLICIT `set application_name` AFTER CONNECT DOES STICK. Same probe:
 *     `set application_name = 'x'` showed up as `x` in `pg_stat_activity`. That
 *     is the only way an owner-mode job can name itself, and it is why
 *     `LABEL_SQL` is a statement to run rather than a field in a client config.
 *     A client config field is silently swallowed by the pooler, which is the
 *     quiet version of this whole file being pointless.
 *
 * Pure except for `readSample`, which needs a client. The decisions are asserted
 * with no database and no clock in scripts/pool-saturation-check.mjs.
 */

/**
 * 70% of max_connections, sustained for two minutes.
 *
 * The fraction and the window are the issue's starting point and they are a
 * judgement, so they are named here rather than inlined at the comparison. 70%
 * of 60 is 42 client backends, which leaves eighteen slots: enough that an
 * operator reading the line still has somewhere to connect from, which is not
 * true at 90%. Two minutes is long enough that a migration's brief fan-out does
 * not page anybody and short enough to land before exhaustion, which in SQ-1377
 * took thirteen minutes to clear.
 */
export const ALARM_FRACTION = 0.70;
export const SUSTAIN_MS = 120_000;

/**
 * Ten seconds, so the two-minute window is thirteen samples rather than three.
 *
 * The sample is one cheap query on one held connection, so the cost of a tight
 * cadence is a round trip per ten seconds. The cost of a loose one is worse than
 * it looks: at a sixty-second cadence, "sustained for two minutes" rests on
 * three readings, and one of them being a scheduling hiccup is the difference
 * between an alarm and silence.
 */
export const SAMPLE_EVERY_MS = 10_000;

/**
 * The band that goes to #ops rather than #main. Not an alarm, a record.
 *
 * At rest this database runs ten client backends, 17%. Crossing half the budget
 * is the first thing that is worth being able to look back at without it being
 * the thing that wakes anybody, and #244 is the standing lesson about which
 * lines go where: 116 of 120 messages in #main were machine heartbeat, and the
 * one failure in them was invisible.
 */
export const WARN_FRACTION = 0.50;

/**
 * usename to what that role actually is.
 *
 * This map is the whole of criterion two. Through a pooler every consumer looks
 * alike, and "the pool is full" without a name is a line that sends somebody to
 * read logs for twenty minutes to learn what the alarm could have said. Every
 * entry was observed in the live `pg_stat_activity`, not guessed from Supabase
 * documentation.
 *
 * `postgres` is the one that matters most. It is the owner role, it arrives over
 * session mode, and it is the hourly backup, a migration, a restore drill or a
 * person at a psql prompt. That is the consumer that caused SQ-1377, and on the
 * role alone it is anonymous between those four, which is why the owner-mode
 * jobs label themselves with LABEL_SQL.
 */
export const CONSUMER_BY_ROLE = {
  squareup_app: "the app's own Supavisor transaction pool",
  postgres: 'owner over session mode: a backup, a migration, a restore or a psql prompt',
  authenticator: 'PostgREST, the Supabase data API',
  pgbouncer: "Supavisor's auth_query",
  supabase_admin: 'Supabase platform internals (postgres_exporter, pg_cron, pg_net)',
};

/**
 * The application_name values the pooler and the platform set themselves. A
 * consumer whose name is one of these has not named itself, so the role is all
 * the information there is.
 */
const GENERIC_APP_NAMES = new Set(['', 'Supavisor', 'Supavisor (auth_query)', 'unknown']);

/**
 * How a consumer is named in the alarm line.
 *
 * Prefers a self-set `application_name`, because a job that went to the trouble
 * of setting one is telling you something the role cannot: `squareup-backup` and
 * `squareup-migrate` are both `postgres`. Falls back to the role and its
 * description, and when the role is unknown says so plainly rather than
 * inventing a category, because a new consumer appearing is itself worth seeing.
 */
export function consumerLabel(role, appName) {
  const app = String(appName ?? '').trim();
  const named = app && !GENERIC_APP_NAMES.has(app);
  const who = role ?? 'unknown role';
  if (named) return `${app} (role ${who})`;
  const what = CONSUMER_BY_ROLE[role];
  return what ? `${who} (${what})` : `${who} (an unrecognised consumer, worth a look on its own)`;
}

/**
 * What an owner-mode job runs to stop being anonymous.
 *
 * A statement and not a connection parameter, for the measured reason in the
 * header: the pooler overwrites the connect-time value and keeps an explicit
 * SET. Parameterised rather than interpolated even though every caller passes a
 * literal, because the day somebody passes a branch name through here it should
 * not be a quoting question.
 */
export const LABEL_SQL = 'select set_config($1, $2, false)';
export const APPLICATION_NAME_SETTING = 'application_name';

/**
 * Name this connection, so the alarm can say which owner-mode job is holding
 * slots instead of reporting `postgres` and leaving the reader to guess between
 * the backup, a migration, a restore drill and a person at a prompt.
 *
 * NEVER THROWS, and that is the whole reason it is a function rather than a
 * line in each caller. A backup that failed because it could not set a cosmetic
 * label has inverted the priority exactly the way scripts/lib/report.mjs
 * describes for a failed chat post. Being anonymous in an alarm is a worse
 * alarm; being unable to back up is a worse outage.
 */
export async function labelConnection(client, name) {
  try {
    await client.query(LABEL_SQL, [APPLICATION_NAME_SETTING, name]);
    return true;
  } catch (e) {
    console.error(`[pool-saturation] could not label this connection as ${name}: ${e.message}`);
    return false;
  }
}

/**
 * The sample. One round trip, because two would describe two different instants
 * and the breakdown would not add up to the total.
 *
 * `backend_type = 'client backend'` is the filter that makes the number mean
 * something (header, point 1). It is applied to the total and to the breakdown
 * from the same CTE so they cannot disagree.
 *
 * `superuser_reserved_connections` is selected because it is the budget that
 * actually runs out: three of the sixty slots are held back for superusers, so
 * the app role has 57, and an alarm that reports headroom against 60 overstates
 * it by three every time.
 */
export const SAMPLE_SQL = `
  with s as (
    select usename, application_name, state, backend_type,
           extract(epoch from (now() - xact_start)) as xact_age_s,
           extract(epoch from (now() - state_change)) as state_age_s
      from pg_stat_activity
  )
  select
    (select count(*) from s where backend_type = 'client backend')::int as used,
    current_setting('max_connections')::int as max_connections,
    current_setting('superuser_reserved_connections')::int as superuser_reserved,
    (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from (
       select usename as role,
              application_name as app,
              count(*)::int as conns,
              count(*) filter (where state = 'active')::int as active,
              count(*) filter (where state = 'idle in transaction')::int as idle_in_txn,
              coalesce(max(xact_age_s), 0)::int as oldest_xact_s,
              coalesce(max(state_age_s), 0)::int as oldest_state_s
         from s
        where backend_type = 'client backend'
        group by 1, 2
     ) x) as consumers`;

/**
 * Read one sample. Returns the shape the decisions below take.
 *
 * Sorting happens HERE rather than in the SQL: `jsonb_agg` over an ordered
 * subquery usually preserves that order and is not promised to, and "usually"
 * is how the largest consumer ends up second in the line.
 */
export async function readSample(client, now = new Date()) {
  const { rows: [r] } = await client.query(SAMPLE_SQL);
  const consumers = (r.consumers ?? [])
    .map((c) => ({
      role: c.role,
      app: c.app,
      label: consumerLabel(c.role, c.app),
      conns: Number(c.conns) || 0,
      active: Number(c.active) || 0,
      idleInTxn: Number(c.idle_in_txn) || 0,
      oldestXactS: Number(c.oldest_xact_s) || 0,
      oldestStateS: Number(c.oldest_state_s) || 0,
    }))
    .sort((a, b) => b.conns - a.conns);
  return {
    at: now,
    used: Number(r.used) || 0,
    max: Number(r.max_connections) || 0,
    superuserReserved: Number(r.superuser_reserved) || 0,
    consumers,
  };
}

/** The fraction of max_connections in use. 0 when max is unreadable, never NaN. */
export function utilisation(sample) {
  if (!sample?.max) return 0;
  return sample.used / sample.max;
}

/** Slots a non-superuser role can still take. This is the headroom that matters. */
export function usableHeadroom(sample) {
  return Math.max(0, (sample.max - sample.superuserReserved) - sample.used);
}

/**
 * Was the threshold held for long enough to call it sustained?
 *
 * Walks backwards from the newest sample while samples are at or over the
 * fraction, and measures the SPAN the run covers rather than counting samples.
 * Counting would quietly depend on the cadence: twelve samples mean two minutes
 * at ten seconds apart and twelve at one second apart, and a sampler that fell
 * behind would alarm early.
 *
 * THE CASE THIS GETS RIGHT ON PURPOSE. A run that is above the threshold for
 * every sample taken, but has only been observed for forty seconds, is NOT an
 * alarm and is NOT health either. It is `rising`, a third answer. Collapsing it
 * into "ok" hides the start of every real event behind the run boundary;
 * collapsing it into "alarm" fires on a migration's fan-out two minutes before
 * the rule says to, which is how a threshold gets widened until it never fires.
 */
export function sustained(samples, { fraction = ALARM_FRACTION, sustainMs = SUSTAIN_MS } = {}) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { kind: 'unknown', why: 'nothing was sampled' };
  }
  const run = [];
  for (let i = samples.length - 1; i >= 0; i--) {
    if (utilisation(samples[i]) < fraction) break;
    run.unshift(samples[i]);
  }
  const peak = samples.reduce((hi, s) => (utilisation(s) > utilisation(hi) ? s : hi), samples[0]);
  if (run.length === 0) return { kind: 'ok', peak };
  const spanMs = run[run.length - 1].at.getTime() - run[0].at.getTime();
  // The run reaching sample zero means we never saw it start, so the span is a
  // floor on the real duration rather than a measurement of it.
  const fromTheStart = run.length === samples.length;
  if (spanMs >= sustainMs) {
    return { kind: 'alarm', peak, run, spanMs, atLeast: fromTheStart };
  }
  return { kind: 'rising', peak, run, spanMs, atLeast: fromTheStart };
}

const pct = (f) => `${(f * 100).toFixed(0)}%`;

/**
 * The consumer breakdown, largest first, as one readable clause.
 *
 * Sorts again rather than trusting the caller. `readSample` already sorts, and
 * relying on that would put the ordering guarantee one function away from the
 * line that depends on it: the cost of being wrong is naming the second-largest
 * consumer in an alarm, which sends somebody to read the wrong logs during an
 * outage. Sorting a list of at most a handful of roles is free.
 */
function who(sample, limit = 3) {
  if (!sample.consumers.length) return 'no client backends to attribute';
  return [...sample.consumers].sort((a, b) => b.conns - a.conns).slice(0, limit).map((c) => {
    const bits = [`${c.conns}`];
    if (c.idleInTxn) bits.push(`${c.idleInTxn} idle in transaction`);
    if (c.oldestXactS > 60) bits.push(`oldest transaction ${c.oldestXactS}s`);
    return `${c.label}: ${bits.join(', ')}`;
  }).join('; ');
}

/**
 * The line a person reads, or null when there is nothing to say.
 *
 * `null` for health is deliberate and is the same shape backup freshness uses:
 * this speaks only when something is wrong, so it can go to #main without
 * becoming the wallpaper that #244 was about.
 *
 * A sample that could not be taken returns its own line and never a healthy
 * one. "We could not measure the pool" is a different fact from "the pool is
 * fine", and during an exhaustion event it is the more interesting of the two:
 * the reason the sampler could not connect may be that there was no slot left
 * for it.
 */
export function verdict(state, { fraction = ALARM_FRACTION } = {}) {
  if (state.kind === 'unknown') {
    return `CONNECTION POOL UNKNOWN: ${state.why}. This is not a report that the pool is healthy, `
      + 'it is a report that nothing measured it. If the sampler could not connect, consider that '
      + 'running out of connections is one reason a connection fails.';
  }
  if (state.kind === 'ok' || state.kind === 'rising') return null;

  const s = state.peak;
  const mins = (state.spanMs / 60_000).toFixed(1);
  const span = state.atLeast ? `at least ${mins} minutes` : `${mins} minutes`;
  return `CONNECTION POOL AT ${pct(utilisation(s))} OF max_connections: ${s.used} of ${s.max} client backends, `
    + `above ${pct(fraction)} for ${span}. `
    + `Consumers, largest first: ${who(s)}. `
    + `${usableHeadroom(s)} slot(s) left of the ${s.max - s.superuserReserved} a non-superuser role may take `
    + `(${s.superuserReserved} are reserved for superusers). `
    + 'At exhaustion Supavisor refuses checkouts with ECHECKOUTTIMEOUT and the app is down, which is SQ-1377 (#310).';
}

/**
 * The #ops line: what this run saw, whether or not it was worth alarming about.
 *
 * Carries the band in a stable position so a caller can compare this run against
 * the last one in the room and post only on a change, which is how the record
 * stays readable at a five-minute cadence (#244).
 */
export function opsLine(state) {
  if (state.kind === 'unknown') return `pool watch: UNKNOWN, ${state.why}`;
  const s = state.peak;
  const band = state.kind === 'alarm' ? 'ALARM'
    : state.kind === 'rising' ? 'rising'
    : utilisation(s) >= WARN_FRACTION ? 'warn' : 'ok';
  return `pool watch: ${band}, peak ${s.used}/${s.max} (${pct(utilisation(s))}), ${who(s, 2)}`;
}

/** The band alone, which is the part a change detector should compare on. */
export function bandOf(line) {
  const m = String(line).match(/^pool watch: ([A-Za-z]+)/);
  return m ? m[1] : null;
}
