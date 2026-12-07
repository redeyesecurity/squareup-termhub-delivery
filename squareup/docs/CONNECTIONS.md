# Connections

The database's connection budget, what spends it, and what says so before it
runs out (#310, SQ-1418).

## The budget

Measured on the live database, 2026-10-10:

| setting | value |
|---|---|
| `max_connections` | 60 |
| `superuser_reserved_connections` | 3 |
| client backends at rest | 10 to 11 |
| peak over one 270s sample window, ordinary traffic | 26 (43 percent) |

So a non-superuser role can take **57**, not 60, and at rest the system sits
around 18 percent of the ceiling. Headroom in the alarm is reported against 57,
because that is the number that runs out first.

The peak figure is why the threshold is where it is rather than lower. A single
270-second window on 2026-10-10 went from 11 to 26 client backends and back, with
the rise almost entirely `squareup_app`: the app's own pool went from 2 to 16
under nothing more than ordinary traffic. 70 percent is 42, comfortably above a
real observed peak of 26, which is the distance an alarm needs if it is not going
to be muted in its first week. It is also the figure to re-read if the app's pool
size is ever raised: 70 percent of 60 stops being the right line if one consumer
can legitimately take 40 of the 57.

Sixty is a small budget, and it is the resource that took SquareUP and the CRM
down. SQ-1377 was read at first as storage pressure, on the belief that the
database was near a 500MB free-tier cap. That premise was wrong twice: the org is
on the pro plan, so the ceiling is 8GB, and the database is 524MB, 6.39 percent
of it. Storage is not close to anything. Connections are.

## Who spends it

Everything arriving through Supavisor reports `application_name = 'Supavisor'`,
so **the consumer is the role, not the application name**. These are the roles
actually present:

| role | what it is |
|---|---|
| `squareup_app` | the app's own Supavisor transaction pool (port 6543) |
| `postgres` | owner over session mode (port 5432): a backup, a migration, a restore, or a person at a psql prompt |
| `authenticator` | PostgREST, the Supabase data API |
| `pgbouncer` | Supavisor's `auth_query` |
| `supabase_admin` | platform internals: `postgres_exporter`, `pg_cron`, `pg_net` |

`postgres` covers four different things, and it is the one that caused the
outage, so the owner-mode jobs name themselves: `squareup-backup-dump`,
`squareup-migrate` and `squareup-pool-watch`.
An alarm that says "the pool is full, `postgres` has it" sends somebody to read
four sets of logs.

The hourly backup opens one pooler connection, `squareup-backup-dump`. Its
verify used to open two more (a headroom probe and the verify itself) plus a
drop at the end of the run; since SQ-1608 the verify restores into a throwaway
Postgres on loopback, so none of those touch the pooler and none are labelled.

That label has to be set **after** connecting. A connect-time
`application_name`, whether through the URL or `PGAPPNAME`, is overwritten by the
pooler; an explicit `set application_name` sticks and shows up in
`pg_stat_activity`. Both were measured. `labelConnection` in
`scripts/lib/pool-saturation.mjs` is the one place that does it, and it never
throws: a backup that failed because it could not set a cosmetic label has
inverted the priority.

## Counting it

`count(*) from pg_stat_activity` is **not** connection usage. The same probe
returned eighteen rows for ten client backends: the other eight were
`walwriter`, `checkpointer`, `archiver`, `background writer`, the autovacuum and
logical replication launchers, and the `pg_cron` and `pg_net` workers. Background
workers come out of `max_worker_processes`, not `max_connections`. Counting rows
reads 30 percent at rest where the truth is 17, which puts the resting baseline
thirteen points closer to the alarm threshold for no reason.

So the count filters `backend_type = 'client backend'`, and the per-consumer
breakdown carries the same filter from the same CTE, so the parts sum to the
whole.

Note also what the **app role** can see. Queried as `squareup_app` through the
transaction pooler, `backend_type` and `state` come back NULL for every row
belonging to another role, and half the rows have no `usename` at all. A sampler
on `SQUAREUP_DATABASE_URL` would count two client backends out of sixty, forever,
and look healthy straight through an outage. The sampler runs as the owner over
session mode for that reason, and for a second one: a checkout from the
transaction pool is exactly what is scarce during the event, so a watcher on that
pool cannot speak at the one moment it must.

## The alarm

`scripts/pool-watch.mjs`, on `.github/workflows/pool-watch.yml`, every five
minutes.

One run holds one session-mode connection and reads every ten seconds for 270
seconds, then decides over the series. The rule is **70 percent of
`max_connections`, held for two minutes**: 42 client backends of 60, which leaves
eighteen slots, enough that whoever reads the line still has somewhere to connect
from. A single reading per run cannot tell a sustained condition from a
migration's brief fan-out, which is why it samples rather than spot-checks, and
the sustain test measures the **span** the run covers rather than counting
samples, so a sampler that falls behind does not alarm early.

There are five bands:

| band | means | goes to |
|---|---|---|
| `ok` | under half the budget | nowhere |
| `warn` | at or over 50 percent | `#ops` on change |
| `rising` | over the threshold, but not yet for two minutes | `#ops` on change |
| `ALARM` | over the threshold for two minutes | `#main`, and `#ops` |
| `UNKNOWN` | the pool could not be measured | `#main`, and `#ops` |

`rising` exists so the case that is neither an alarm nor health has somewhere to
go. Folding it into `ok` hides the start of every real event; folding it into
`ALARM` fires two minutes before the rule says to, which is how a threshold gets
widened until it never fires.

`UNKNOWN` is reported as its own fact and never as health. During an exhaustion
event, one reason a connection fails is that there is no slot left for it, so
reporting "we could not measure" as "fine" would report the outage as fine. This
is the same distinction `scripts/lib/backup-freshness.mjs` draws between an
unreadable bucket and a missing backup.

`#main` gets a line when the band **changes**, not every five minutes. 288 lines
a day is the shape of #244, where 116 of the last 120 messages in `#main` were
machine heartbeat and the one real failure among them was invisible. The previous
band is read from the last `pool watch:` line in `#ops`, so there is one source of
truth and no state file.

### Looking at it by hand

```
npm run pool:watch -- --once
```

Prints current utilisation and every consumer, largest first, with active, idle
in transaction, and oldest transaction age. Posts nothing: one reading is not
grounds for a line in a room.

### What it does not do

It never terminates or cancels a backend, and `scripts/pool-saturation-check.mjs`
asserts that it cannot. `pg_terminate_backend` on the largest consumer is one
line from here and it is the wrong one: during a migration the largest consumer
is the migration, and killing it halfway is worse than the saturation. Reporting
is the job, the same line `scripts/board-hygiene.mjs` holds when it reports what
is sitting and never merges.

A red tick on `pool-watch` means the job could not measure, not that the pool is
saturated. A saturation it found and reported is a success for the job: the alarm
is the line in `#main`. A workflow that went red for the length of every real
event is a workflow people filter out, which would lose the alarm in a second
place.

## What is not covered

- **The gaps between sample windows (#356).** The watch is awake for about nine
  tenths of the clock. Thirty seconds between windows is unwatched, and GitHub
  delays scheduled workflows under load by an amount we do not control, so a
  saturation that starts and ends inside a gap is missed. #356 carries the fix
  that removes the dependency on runner allocation entirely: `pg_cron` sampling
  into a table, which the database already has the extensions for.
- **A trend to look at (#357).** The alarm reaches a person, and between alarms
  there is no surface showing whether utilisation has been creeping for a week.
  The sampler is deliberately stateless, so there is no series behind a panel;
  the storage that a panel needs is the same table #356 wants, so it belongs
  with that one.

## Prevention, which is the other half

#309 is the half that removes a way to empty the pool rather than observing it:
`SQUAREUP_MIGRATION_URL` moved to session mode and `scripts/backup.mjs` refuses a
pooler host on 6543 before it connects. `scripts/pool-watch.mjs` reuses the same
guard. Both halves are worth having and neither replaces the other: there are
sixty slots and more than one way to spend them. `docs/BACKUPS.md` has the owner
connection's side of it.
