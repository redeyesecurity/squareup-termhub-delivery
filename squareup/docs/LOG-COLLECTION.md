# Log collection

SquareUP is a Caver data source. Every mutation it records is shipped into
Caver, so "who claimed what, when" is a search rather than a database query, and
SquareUP is a customer-zero demo of Caver ingesting a real SaaS audit trail.

Filed under SQ-483. This page is the collection side: **where the records land
and how long they stay** (SQ-487), and the three shippers that put them there:
`scripts/caver-shipper.mjs` for the audit trail, `caver-app-shipper.mjs` for the
application log, `caver-postgres-shipper.mjs` for the database's own.

## What lands where

| Sourcetype | Index | Kept | Ships | Scheduled by |
|---|---|---|---|---|
| `squareup:event` | `squareup_audit` | 400 days | `scripts/caver-shipper.mjs` | `ai.etairos.squareup-caver-shipper` |
| `squareup:app` | `squareup_ops` | 30 days | `scripts/caver-app-shipper.mjs` (SQ-485) | `ai.etairos.squareup-caver-app-shipper` |
| `squareup:postgres` | `squareup_ops` | 30 days | `scripts/caver-postgres-shipper.mjs` (SQ-486) | nothing, see below (#352) |

`source` is `squareup` on every record, whichever stream wrote it.

The declaration is `infra/caver-config.mjs` and nothing else decides this. The
shipper asks `routeFor('event')`, `npm run caver:policy` renders the operator's
side of it, and `npm run check:caver-collection` asserts the rules it has to
keep. Print the current policy, and which taps are actually open, with:

```bash
npm run caver:policy
```

**That last column is in the table because leaving it out cost a year.** Until
2026-10-10 this page and `infra/caver-config.mjs` both said all three streams
shipped "now", and two of them had never run once. See *What schedules them*
below before trusting a row of it.

## What schedules them

A written shipper and a running shipper are indistinguishable from inside this
repo, so the schedule is declared next to the routing and checked in CI.

Each stream in `infra/caver-config.mjs` carries either a `schedule`, the launchd
label of the job that runs it, or an `unscheduled` line saying why nothing does
and citing the issue where that is tracked. Exactly one of the two, never
neither: `scripts/shipper-schedule-check.mjs` refuses a stream that answers for
itself with silence, and it also refuses a `schedule` whose plist is not
committed in `tools/launchd/`, or is committed but invokes a different stream's
script, or has no interval on it, or hands node a relative main path.

The plists are the source of truth and the box gets a copy of them:

```bash
scripts/install-shipper.sh            # every plist in tools/launchd
scripts/install-shipper.sh app        # just the app shipper's job
```

It installs the whole directory on purpose. It used to name one label in a
variable, which is the exact mechanism by which `caver-app-shipper.mjs` was
written for SQ-485, committed, documented as live, and then scheduled by
nothing (#205). The plist would not have helped on its own, because nothing
copied it.

Two things about that outage are worth keeping, because both of them are the
reason it lasted:

- **A shipper that never starts cannot report that it never started.** This one
  has a stall alarm for precisely the silence it was in, 60 minutes of records
  sitting past a cursor that has not moved. The alarm never fired because the
  alarm is in the script, and the script was never invoked. Liveness has to be
  checked by something that is not the thing being checked.
- **An empty sourcetype looks like a quiet source.** There was no error anywhere
  to find. It surfaced from the opposite end of the system: a retention window
  on `app_logs` could not be shortened because nothing could prove a second copy
  of those rows existed (#203, #204), and the reason it could not was this.

`squareup:postgres` is declared, written and deliberately unscheduled.
`scripts/caver-postgres-shipper.mjs` calls `need('SQUAREUP_SUPABASE_ACCESS_TOKEN')`
and that secret is not in Doppler `squareup/prd`, which holds only
`SQUAREUP_SUPABASE_PROJECT_REF`, so a job for it would exit 1 every five minutes
and leave the stream exactly as empty with noise on top. Minting that token is
an operator's call and #352 tracks it; the check keeps the reason from quietly
becoming an absence again.

## The app tap

`squareup:app` is the app's own request lines: one record per log call, with the
request id that ties a set of them together (SQ-484). They land in
`squareup.app_logs`, and `scripts/caver-app-shipper.mjs` polls
`GET /api/v1/logs?since=` for them with a read-only key, the same way the event
shipper polls `/api/v1/events`.

It is an API and not a database grant because the rows are reachable no other
way. They are in a managed Postgres the collector has no credential for and
should not be given one for, and the stdout copy of every record goes to a
Netlify function log only a human with a dashboard can read.

Three things worth knowing before reading a `squareup:app` record:

- **A poll stops short of the newest row, on purpose.** Ids come from a
  `bigserial`, which hands out numbers at insert time and not at commit time, so
  a row with a lower id can become visible after a reader has gone past it, and
  a cursor that has gone past it never comes back for it. Nothing errors and
  nothing looks wrong in SquareUP: the row is in the table and every page that
  reads the log still reads it. The only trace is a hole in the lake. So the
  route stops at a horizon, the highest id whose row Postgres began writing more
  than `settle_ms` ago, read off `wrote_at` (`db/023_app_logs_wrote_at.sql`),
  which is the one column on the row that runs in the same order as the id.
  `db/022_app_logs.sql` named this edge and left the decision to SQ-485; this is
  the decision. It is a window and not a proof: an insert slower than the window
  can still be missed, which is why the provable record is `squareup:event`.
- **The shipper stores the cursor the server hands back**, not the last id it
  saw. They are usually the same number and they are not the same thing:
  a page that ended before the horizon has considered everything up to it.
- **The tap logs its own polls**, and that is left alone. Every request to
  `/api/v1/logs` writes an access line, so one record per poll is the floor and
  the stream is never empty. That makes it a heartbeat: silence in
  `sourcetype=squareup:app` means the tap stopped, not that the site was quiet.

The record itself is a HELD envelope: `time`, `index`, `sourcetype`, `source`,
`host`, and the searchable payload under `event`. That last key is the
receiver's and not ours. `DecodeHEC` in caver-go `internal/ingest/event.go`
reads exactly those six and refuses a body whose `event` is absent with
`400 held envelope missing 'event'`. This stream and the Postgres one below
nested their payload under `log` until 2026-10-10, which is not a different
arrangement of the payload but no payload at all: both were unshippable, and
because neither had ever been scheduled, no batch was ever offered to a
collector that would have said so (#205). Inside the envelope they still share
field names with each other, which is where that sharing was always doing the
work. The action is `action` rather than `event`, because `event.event` is
legal and unreadable, and `eventRecord` had already settled the question.

Redaction for this stream happens at the source, in `src/lib/log.ts` (SQ-484),
before the line is printed and before the row is written. That is the only place
it does any good: a credential that reached `squareup.app_logs` is already
stored, and masking it on the way out would hide it from the lake and from
nobody else. The Postgres stream below is the opposite case and redacts on the
way out, because its source has never heard of any of this.

## The Postgres tap

Nothing in `squareup:app` sees a connection refused before the app runs, a
deadlock the app's retry swallowed, or the pooler dropping a session, because
those never reach the app: they only exist in Postgres's own log. That log
lives on Supabase's side, not in a table `SQUAREUP_DATABASE_URL` can select
from, so
`scripts/caver-postgres-shipper.mjs` reads it through the Management API's
`logs.all` analytics endpoint instead, using `SQUAREUP_SUPABASE_PROJECT_REF`
and a new `SQUAREUP_SUPABASE_ACCESS_TOKEN`, and ships it on `routeFor('postgres')`
same as the event shipper ships on `routeFor('event')`.

Two things worth knowing before reading a `squareup:postgres` record:

- **The cursor is a timestamp, not an id.** The Management API has no strictly
  increasing id to page on, only microsecond `timestamp`. Two rows can share
  the exact microsecond under load; a poll cut off between them misses the
  later one on the next run. Rare, and the same shape of sharp edge
  `db/022_app_logs.sql` documents for its own cursor: written down rather than
  hidden.
- **Redaction is smaller than the app log's.** Postgres logs the query text in
  the clear, so `postgresRecord` masks `su_live_` keys, bearer values and the
  password half of a connection URI in `message`, `query`, `detail` and `hint`
  before the record leaves this process. It does not attempt everything
  `src/lib/log.ts` (SQ-484) does: two shapes worth catching here, not a
  general-purpose scrubber.

## Why two indexes

Caver deletes data per **index**, not per sourcetype
(`internal/lake/retention.go`, `DaysForIndex`). One index for all of SquareUP
would force a single window on streams that want very different ones: either the
audit trail ages out early, or a year of request logs is paid for to keep it.

So the split is the retention policy, not taxonomy for its own sake, and the
check asserts the two windows stay different. If they ever converge, one index is
the simpler answer.

`squareup_audit` is 400 days because that is `backups.retentionDays.monthly`: the
searchable trail of what happened and the restorable database it happened to
cover the same window. A trail that expires first leaves a recoverable database
nobody can explain.

## Why it is declared here at all

Before this, the shipper wrote to `index=dev_workflow`, the shared demo lake,
with the name as a default in one `const`. Three things were wrong with that.

- **No retention.** Unlimited is Caver's default and the safe one, but it is the
  wrong answer for a stream that grows forever, and SquareUP could not be given a
  window without giving every other source in `dev_workflow` the same one.
- **Nothing to diff.** `infra/config.mjs` exists so that nothing about the
  running system is configured only in somebody's browser. An index name living
  in a script's fallback value is the same problem with a different hiding place.
- **A shared namespace.** A search for SquareUP's data had to filter a lake it
  shared with every other demo source, and anything else writing
  `sourcetype=squareup:*` would have landed in the middle of it.

## The operator's half

SquareUP cannot apply the retention side itself. The shipper holds a HELD
collector token, which writes events and configures nothing, and Caver's
retention is operator configuration on the collector host. So this repo is the
source of truth and renders the two values to set:

```bash
npm run caver:policy -- --env
```

```
CAVER_LAKE_OVERRIDES={"squareup_audit":{"retentionDays":400},"squareup_ops":{"retentionDays":30}}
CAVER_LAKE_RETENTION_OVERRIDES={"squareup_audit":400,"squareup_ops":30}
```

Both are rendered, and they agree. `CAVER_LAKE_OVERRIDES` is the indexes.conf
policy layer and takes precedence; `CAVER_LAKE_RETENTION_OVERRIDES` is the older
per-index day map, which a collector that has not taken the newer key still
honours.

**Merge them into what the collector already carries.** Both variables hold every
source's indexes, and these name SquareUP's two only, so pasting them as a
replacement drops everyone else's policy.

Two things about the values are worth knowing before typing one by hand, which is
why they are rendered rather than written out as prose:

- A window shorter than **7 days** is clamped up to 7 and enforced there
  (`defaultRetentionMinDays`). A declared `1` is not a one-day window and nothing
  says so. `check:caver-collection` fails on any window the floor would move.
- A map that does not parse is discarded best-effort with a log line, leaving
  every index on the unlimited default. That looks exactly like a policy that is
  working.

## The cutover

Moving off `dev_workflow` is forward-only. Events already shipped stay where they
were written, and the cursor in
`~/Library/Application Support/redeye/squareup-caver-shipper.json` does not
replay them, which is the point of the cursor. A search that spans the cutover
has to name both indexes until the old records age out of `dev_workflow`.

If `CAVER_INGEST_AUTOCREATE_INDEX` is on, which is the default, the first batch
after this change creates `squareup_audit` on arrival. If it is off, the batch is
routed to the catch-all `index=unknown` instead: no data is dropped, the HELD
response is still `200`, and the shipper's log still says it shipped. So the
first run after the cutover is worth reading rather than assuming, and the
shipper now names the index it wrote to on every line for that reason.

## What CI asserts

`npm run check:caver-collection`, with no gateway, no token and no lake. Each
assertion is there because the thing it catches is silent in production: a stream
routed back into the shared lake, an index name nothing declared, a sourcetype
outside the `squareup:` namespace, an index left unlimited, a window the floor
would quietly move, a rendered policy that names another source's index, and the
record the shipper actually builds disagreeing with the declaration it is
supposed to come from.

`npm run check:logs-pull` is the other half, over the app tap's own rules: what
`GET /api/v1/logs` accepts and where one poll of it stops. Same reasoning, one
step earlier in the pipe. A cursor that steps over a row loses it with nothing
to read anywhere, a filter ignored for being unrecognised returns more than was
asked for, and a cursor that will not advance re-reads a growing range on every
poll while reporting zero.

`npm run check:shipper-schedule` is the third, and it is about whether any of
the above ever runs. Everything the other two assert is true of a shipper that
is never invoked, which is how this page described a live stream whose cursor
was still 0. It asserts a stream is scheduled or says why not with an issue
number, that the named launchd job is committed here and invokes that stream's
script and no other, that it has an interval rather than only `RunAtLoad`, that
it hands node an absolute main path, that no committed plist is unclaimed by a
declared stream, and that `install-shipper.sh` installs the directory rather
than a name. Every one of those fails quietly in production: a job on the wrong
script ships one stream twice and leaves another empty, `RunAtLoad` with no
interval runs once per boot and reads as scheduled in `launchctl list` for the
rest of the month, and a relative main path is resolved through an
interruptible `process.cwd()` that has already cost five days of events (#353).
