# Backups

A verified hourly dump of the `squareup` schema and the roles and grants it
needs, encrypted, off-provider. Filed and decided in redeye_squareup#30;
hardened to hourly, drilled on a fresh instance, and given key custody in #90 /
SQ-342; given its privileges and its roles in #193 / SQ-1424.

## Current state: local, no AWS (#432)

AWS is locked out and is not coming back (Matt, 2026-11-24: "everything stays
local now"). The S3 upload had been failing with `InvalidAccessKeyId` since about
2026-11-23 17:00Z, and the freshness check had been saying `backup freshness
UNKNOWN` hourly since. So the destination is a **directory** now, and the S3
backend is still in the code behind a setting. Where the rest of this file says
"the bucket", "upload" or "Actions", read "the store", "write" and "the NAS job":
the mechanics (dump, globals, pack, verify by restore, key custody, drill) are
unchanged, and only the place the artefacts live moved.

**Where it runs.** The DS1520 NAS (`claw@192.168.1.239`), DSM task "SquareUP daily
backup", **once a day at 03:27**, as root, running `scripts/nas-backup-run.sh`
from `/volume1/docker/squareup-backup/app` (a snapshot installed by
`scripts/nas-backup-deploy.sh`, the commit is named in `app/DEPLOYED`). It takes its
secrets from `/volume1/docker/squareup-backup/env/backup.env` (root only, mode
600): `SQUAREUP_MIGRATION_URL`, `SQUAREUP_BACKUP_KEY` and the reporter key. No AWS
variables are in it any more. The Mac launchd backup (`backup-mac.sh`) was retired
on 2026-11-12 and the cadence is **daily, not hourly**, so the RPO is a day, not an
hour (see below).

**Where the artefacts are.** `/volume1/docker/squareup-backup/local/` on the NAS,
mounted at `/local` inside the tools container:

```
local/hourly/<stamp>.sql.gz.enc         + .roles.sql.gz.enc   (2 days)
local/daily/<stamp>.sql.gz.enc          + .roles.sql.gz.enc   (35 days)
local/monthly/<yyyy-mm>.sql.gz.enc      + .roles.sql.gz.enc   (400 days)
```

Each artefact has a `.meta.json` beside it (the key check value and hashes the S3
metadata used to carry) and a `.sha256` line for `sha256sum -c`. Same envelope,
same AES-256-GCM, same key, encrypted on the NAS before it touches the disk, mode
0600 inside a 0700 directory, written to a temp name, fsynced and renamed so a
killed run never leaves a truncated file under a real name.

**Choosing the backend.** One setting, `SQUAREUP_BACKUP_BACKEND`, `local` (the
default, `backups.backend` in `infra/backups-config.mjs`) or `s3`. The local root
is `SQUAREUP_BACKUP_LOCAL_DIR` or `--local-dir`, default
`/volume1/docker/squareup-backup/local`. `SQUAREUP_BACKUP_COPY_DIR` (comma
separated) names extra directories every artefact is also written to, for a
second volume; it is unset, because no second volume is documented as reachable
from the job, and a failed second copy is reported as its own line, `backup
INCOMPLETE (... the SECOND COPY failed, so there is one copy, not two)`. To go
back to S3: set `SQUAREUP_BACKUP_BACKEND=s3` in `backup.env`, put the three
`AWS_*` variables back, and keep `infra/backups-config.mjs` bucket and lifecycle
as they are. `scripts/lib/backup-store.mjs` is the one place both backends live,
and `scripts/backup-store-check.mjs` pins them.

**Retention.** S3 lifecycle did the pruning; a directory has none, so
`scripts/lib/backup-retention.mjs` does, with the same windows (hourly 2 days,
daily 35, monthly 400). It is a pure function: names and times in, names to
delete out. It runs only after a run that **passed its verify stage**, never
deletes the newest data artefact of a tier (or that artefact's roles sibling),
removes a data artefact and its roles sibling together, and ignores any name that
is not an artefact. A prune failure is logged and does not fail the backup.
`scripts/backup-retention-check.mjs` asserts all of it with no disk.

**Freshness.** `board-hygiene` reads the newest hourly-tier DATA artefact from the
same store, through the same interface. The window follows the cadence: a daily
job is stale after 27 hours (24 plus the old three hours of slack), an hourly one
after 3. Verdicts are unchanged in kind: silent when fresh, `NO BACKUP IN N
HOURS` when stale, `NO BACKUP ARTEFACT AT ALL` when the store is empty, and
`backup freshness UNKNOWN: could not read <the store>` when the directory cannot
be read, which is never reported as stale. **board-hygiene runs on the Mac, and
the artefacts are on the NAS**: the check only works there if
`SQUAREUP_BACKUP_LOCAL_DIR` points at a path the Mac can read (a mount of the
NAS directory). The directory is root-only on purpose, so until a read path
exists the Mac will say UNKNOWN, honestly, rather than guess. Resolving that is an
open decision, tracked in #432.

**What off-site protection is now MISSING.** With AWS gone, **there is no copy of
the SquareUP backups away from the house.** Every artefact is on the DS1520 in the
same building as the Mac and the production DB's operator. Fire, theft, flood, or
ransomware that reaches the NAS takes the history with it. The database itself is
still on the provider (Supabase), which is the only thing that is off-site, and it
is the thing being protected. Nothing else carries these artefacts unless the
weekly full encrypted backup of the NAS (home-infrastructure `backup/`) is
confirmed to include `/volume1/docker/squareup-backup/local`, and **that has not
been confirmed from this repo**. Until it is, treat the position as: one copy,
in the house, RPO one day. A second volume via `SQUAREUP_BACKUP_COPY_DIR` helps
with disk loss, not with the house.

**Deploying this change.** From a Mac with `secrets` and `sshpass`, from a clean
checkout of the merged commit: `bash scripts/nas-backup-deploy.sh --run`. It
refreshes the app snapshot on the NAS, rewrites `backup.env` WITHOUT the AWS
variables, and leaves the DSM task as it is. The first run writes to `local/`
(the old #430 files in `local/` are already in this layout and are kept; the
pruner will treat them by their age) and then drills the newest artefact from
there. Nothing needs setting for the defaults, because `nas-backup-run.sh`
already mounts `local/` at `/local` and exports `SQUAREUP_BACKUP_LOCAL_DIR`.

## What runs (historical: the S3 and Actions design, #30)

`.github/workflows/backup.yml`, at half past every hour, and on demand from the
Actions tab. It runs `scripts/backup.mjs`, which:

1. **dumps** the `squareup` schema with `pg_dump` as the owner
   (`SQUAREUP_MIGRATION_URL`), **with its privileges**. The app role cannot read
   `pg_catalog` widely enough to dump cleanly, and should not be able to.
   `--no-owner` stays, because ownership belongs to the cluster being restored
   into and every restore path here runs as the owner.
2. **dumps the globals** with `pg_dumpall --globals-only --no-role-passwords`:
   the roles, their attributes and settings, and their memberships. See
   **Roles and grants** below for why this is a second artefact rather than part
   of the first, and why the passwords are left out.

   `pg_dumpall` has to be 17 for the same reason `pg_dump` does, and the job
   asserts both before it dumps anything. `scripts/pg17-client.sh` puts one
   directory on `PATH` and both binaries ship in `postgresql-client-17`, so
   they are normally right or wrong together, but this step happens after the
   925 MB dump: unasserted, a runner missing it would pay for the whole dump
   and then fail, hourly.
3. **packs** both: gzip, then AES-256-GCM with `SQUAREUP_BACKUP_KEY`. Random
   12-byte IV prepended, 16-byte auth tag appended, its own IV per object. Same
   envelope as the CRM's backup, so one restore story covers both.
4. **uploads** (to the local store since #432; this is the S3 layout, still true with `SQUAREUP_BACKUP_BACKEND=s3`) to `s3://squareup-backups-473724155364/hourly/<stamp>.sql.gz.enc`
   and `hourly/<stamp>.roles.sql.gz.enc` every run, plus `daily/<stamp>` and
   `monthly/<yyyy-mm>` whenever the day or the month does not have one yet.
   Lifecycle on the bucket: hourly 2 days, daily 35 days, monthly 400 days. The
   roles object shares its data artefact's stamp and prefix, so one lifecycle
   rule expires the pair together and neither can age out alone. Public access
   is blocked and SSE-S3 is on as a second layer. Every object carries the check
   value of the key that wrote it (see **Key custody**).

   The daily and monthly artefacts are not separate jobs and are not tied to a
   particular slot. GitHub's scheduler drifts and sometimes skips an hour
   outright, and a rule of the form "the 08:30 run writes the daily one" loses
   the whole day when that run lands at 09:05, leaving a permanent hole in the
   35-day history. "Write it if the period has none yet" repairs itself on the
   next run. The rule lives in `scripts/lib/backup-tiers.mjs` and is asserted
   by `npm run check:backup-tiers` in CI, with no bucket and no clock.

   "Does this period have an artefact yet" means a DATA artefact. A period holds
   two objects now, and a run that wrote the roles object and then died would
   otherwise tell the next run that the day was covered, which is exactly the
   permanent hole in the 35-day history the self-healing rule exists to prevent.
5. **verifies**: the encrypted artefact that was uploaded (not the in-memory
   plain text) is decrypted and restored into a **throwaway Postgres 17 on the
   runner** (SQ-1608), never the production database. The roles artefact is
   applied first, as a real recovery does, then the data is restored into
   `squareup` through `psql --single-transaction`, and every table is compared
   against the dump snapshot **by row count and by content digest**. Any
   mismatch fails the run.

   Counts alone were the wrong instrument. `attachments.data` is `bytea`, and a
   restore that brought back every attachment row with an empty body matched on
   every count. The digest hashes the rendered rows, so value-level loss is
   visible; `attachments` specifically must be compared, and the run fails if it
   was not, because "nothing wrong" and "nothing looked at" must not print the
   same.
   Before any of that, the two artefacts are checked against each other:
   every role the dump's GRANT statements name must be a role the globals
   artefact creates. That assertion is the whole of #193 in one line, it needs
   no database and no restore, and a pair that fails it is never uploaded.

   **Why it is off production.** The verify used to restore a full second copy
   of the `squareup` schema into the live database. #189 recorded a live schema
   of 344 MB against a 500 MB free-plan cap that is org and disk wide, so a copy
   could exceed the ceiling by construction; over the cap Postgres cannot extend
   a relation, every INSERT blocks on `Lock:extend` holding its pooler
   connection, and SquareUP and the CRM go down. It did, three times in 24 hours
   (#192, #308), and the hourly job ran `--no-verify` for a month.

   **How it is guaranteed off production.**
   - `scripts/pg-scratch.sh start|assert-empty|stop` is the one implementation
     of the scratch instance, used by `backup.yml` and `restore-drill.yml`: an
     `initdb` cluster run as an unprivileged user on `127.0.0.1:5433`, trust
     auth, listening on loopback only, removed by an `if: always()` step.
   - `scripts/backup.mjs` takes the target explicitly (`--verify-url`, or
     `SQUAREUP_VERIFY_URL`) and `scripts/lib/verify-target.mjs` refuses anything
     that is not loopback (`127.0.0.1`, `localhost`, `::1`), including a libpq
     `host=` override or a comma host list on a loopback-looking URL. The refusal
     is at startup, before anything connects or uploads, and again next to the
     restore, which drops `squareup` on its target.
   - `scripts/verify-off-prod-check.mjs` pins all of it in CI: the guard, that
     `backup.mjs` run for real dies on a production-shaped URL, that `backup.yml`
     has no `--no-verify`, and that every restore in `backup.mjs` targets the
     verify URL and never the dump URL.

   **What was removed, and why.** SQ-1425 added a headroom probe
   (`verify-headroom.mjs`, refuse a copy that plus 64 MB would not fit the cap),
   a per-run scratch schema with a sweep of leftovers (`verify-schema.mjs`) and an
   end-of-run drop that also fired on a throw or SIGTERM. All of it guarded a
   restore INTO production. Nothing writes into production any more, so none of
   it is load-bearing, and leaving it would be code claiming to protect a
   database it no longer touches. The run's teardown is the scratch cluster's
   deletion, which the workflow does whether the run passed, failed or was
   cancelled. `backups.verify` (the cap and margin) left `infra/backups-config.mjs`
   with them. `scripts/exit-hooks-check.mjs` keeps the half of the old cleanup
   check that was never about the verify: one owner of SIGINT/SIGTERM.

   **Runner.** Unchanged: the self-hosted `qa-lane` pool, because hosted runners
   cannot start while the account is at its Actions spending limit (SQ-810). The
   job unpacks the PG17 server beside the client with `pg17-client.sh` (nothing
   installed, no root package install, SQ-808), the same call the weekly drill
   makes. The backup is not split from the verify: one job, no dump artifact.
   Timeout is 45 minutes, up from 30, because the job now also restores.
6. **reports** one line as `squareup-copper_15`. Every run goes to `#ops`, and
   `#main` gets a CHANGE: a failure after a success, or a recovery after a
   failure. A second consecutive failure is not a change, because a line
   repeated every hour is a line people learn to scroll past. That is what
   happened to this one: 116 of the last 120 messages in `#main` were this
   report and the board-hygiene report, so the FAILED at 17:38 on 2026-09-19
   arrived in a stream nobody was reading (#244).

**A failed run is not always a missing backup.** The report says which: `backup
UNVERIFIED` means the artefact IS in the bucket and the verify stage failed,
`backup INCOMPLETE` means the data artefact is in the bucket and its roles
sibling is not, and `backup FAILED, NO ARTEFACT WRITTEN` means the hour has
nothing to restore from. They are three different severities and the first two
used to be worded as the third, so the 17:30 run on 2026-09-19, which dumped,
packed and uploaded and then died 55 seconds later on the verify connection,
read as an hour with no backup (#254).

That connection now retries three times over nine seconds when the pooler
answers `(EAUTHQUERY) auth_query secret check timed out` or reports itself
saturated. It is safe there and nowhere else: by then the artefact is already
durable, so a retry risks nothing. A wrong password is not retried, because it
fails the same way three times and delaying the report helps nobody.

**Silence is never success, and something has to say so.** That sentence used to
sit here as policy with nothing behind it, which is how SQ-810 happened: four
consecutive runs died with zero steps and an empty log, and a sweeper looking at
the workflow found it, not an alarm. A job cannot alarm about not running.

So `scripts/board-hygiene.mjs`, which runs hourly on its own workflow, reads the
age of the newest DATA artefact under the `hourly/` prefix and raises in `#main`
when it is older than three hours, two missed runs plus slack. The roles siblings
under the same prefix are skipped: they are written seconds after the object they
belong to, so counting them would almost never change the age, and the one run
where it did would be a run that wrote roles and no data (#193). It reads the BUCKET,
not the room: an artefact is what a restore needs, a chat line only proves a
message was posted, and if the two disagree the bucket is right. The decisions
are asserted without a bucket in `scripts/backup-freshness-check.mjs`, including
the cases that would make the alarm worse than nothing, an empty bucket reading
as fresh and an unreadable one reading as missing.

What this does NOT cover is both jobs stopping at once. Two jobs watching each
other costs no new cron and no new credential, and it has that hole; it is named
here so nobody mistakes it for covered.

A dump nobody has restored is a hope. Step 5 is the point.

## Roles and grants

Until #193 the dump ran `--no-owner --no-privileges`, so a restore produced
tables that exist and an application that cannot read them. The database has
`squareup_app` (the role the app connects as, `search_path` pinned to
`squareup`) and `authenticator`, and the artefact contained neither the roles nor
one grant. Nothing failed anywhere: the restore came up clean and the app would
have got `permission denied for table issues`, which is a thing you find out
during a recovery.

**Dropping the two flags is not the fix.** Roles live outside every database, so
`pg_dump` cannot see them; it can only emit `GRANT` statements naming roles it
assumes already exist, and restoring those into a cluster whose roles do not
match stops on the first one. So there are two artefacts and an order:

```bash
# 1. the roles, first
node scripts/restore.mjs <stamp>.sql.gz.enc --into squareup --roles <stamp>.roles.sql.gz.enc
#    ^ --roles applies the sibling before the data, in one command
```

`--roles` is explicit and never automatic, because roles are cluster-wide:
applying them is the one part of a restore that reaches outside the schema being
restored. You want it on every restore into a fresh Postgres and on none into
this database, where the roles are already there. The restore says so itself: a
data restore that stops on `role "squareup_app" does not exist` prints the
`--roles` key to pass.

**Not in one file, on purpose.** The hourly verify restores the DATA artefact
into a scratch schema on the live database. A single file would mean running
`CREATE ROLE` and cluster-wide `GRANT` against production every hour, which is
not a thing a verify should be able to do. Two objects under one stamp and one
prefix keeps the lifecycle rule honest instead.

**No passwords.** `pg_dumpall --globals-only` without `--no-role-passwords`
succeeds here, and measured on 2026-10-10 it emits SCRAM-SHA-256 verifiers for
ten roles, `supabase_admin` (SUPERUSER) and `postgres` among them. The artefact
is encrypted, but an hourly object carrying every login secret in the cluster
turns losing the backup key into a credential breach on top of a data breach.
The roles, their attributes, their settings and their memberships all restore
without them; a recovery sets passwords from Doppler. The CRM's nightly full
backup made the same call (ETAIROS_CRM#385).

**The pair has to agree, and that is checked hourly.** Every role the dump's
grants name must be a role the globals artefact creates. It is read off the dump
on disk, line by line with the `COPY` blocks skipped, because a ticket comment in
SquareUP can legitimately contain the text of a `GRANT` statement and the dump is
925 MB of plain SQL (measured 2026-10-10): well past the 512 MB string ceiling
that broke every restore path for 25 hours in #185. A pair that disagrees is
never uploaded. `npm run check:backup-globals` asserts all of it in CI with no
database and no bucket.

Measured against the live database on 2026-10-10: 16 roles in 5.6 KB, and the
dump's privileges name exactly `squareup_app` and `postgres`, the latter through
the three `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA squareup`
statements this file used to claim were carrying the app role's grants through a
restore while `--no-privileges` was removing them.

### Which schemas, and why `public` is not one of them

The dump is `--schema=squareup` and nothing else. That is a decision, and #193
asked for it to be written down here so nobody reads it as an oversight.

- **`public` in this same database is the CRM** (`signable_documents`,
  `prospect_briefs`, `contacts`, `activities`). It is covered, nightly rather
  than hourly, and not by this repo: `com.redeye.crm-full-backup` (launchd on the
  Mac, `~/.local/libexec/crm-backup/crm-full-backup.sh`, ETAIROS_CRM#385) dumps
  the WHOLE database of this same Supabase project with no `--schema` filter,
  age-encrypts it, verifies by age round trip, copies it to the NAS with a
  sha256 check, and `com.redeye.crm-backup-freshness` alarms when it goes stale.
  Its own globals come from `pg_dumpall --globals-only --no-role-passwords`, the
  same call as here. So `public` is in a verified artefact every night, and
  dumping it here as well would write a second copy of it twenty-four times a
  day. The RPO difference is real and is the thing to revisit if the CRM ever
  needs an hourly floor.
- **The platform schemas (`auth`, `storage`, `realtime`, `vault`,
  `extensions`) are deliberately absent.** They are Supabase-managed: they
  conflict on a restore back into Supabase and fail on a restore into vanilla
  Postgres. Keeping them out is what makes this artefact portable off the
  provider, which is the whole point of the section at the end of this file.

`scripts/backup-globals-check.mjs` fails if a second `--schema` appears in
`scripts/backup.mjs`, so widening this is a decision a person makes here rather
than a tidy-up somebody lands by accident.

## The fresh-instance drill

Step 4 restores into the **live** database. That proves the artefact is
readable and proves nothing about the day the provider is gone, because it
never leaves the provider.

`.github/workflows/restore-drill.yml` runs weekly and on demand, on the
self-hosted qa-lane pool. It brings up a Postgres 17 instance that did not exist
when the job started, asserts the target is empty (a drill against a database that already had SquareUP in it
would pass without restoring anything), restores the newest artefact into it,
and then:

- **the roles artefact applied first**, and every role it declares present on
  the new instance afterwards. The drill fetches the sibling of whichever
  artefact it chose; `--roles-file` points at one on offline media, and
  `--allow-no-roles` is for rehearsing against an artefact from before #193
  deliberately. A data restore stops on its first grant without this
- every table present, and the tables a SquareUP cannot be without are populated
- content digests recomputed on the new instance
- **attachment bytes intact**: `octet_length(data)` must equal the recorded
  `size_bytes` on every row, and the drill fails if there were no attachments
  to check at all, since that comparison is vacuously true on an empty table
- **`squareup_app` present and able to read and write what came back**, asked of
  the restored instance with `has_schema_privilege` and `has_table_privilege`
  rather than by looking for ACL text in a file. Tables the application cannot
  touch are not a restored system, and this drill passed for weeks on exactly
  that (#193)
- `db:migrate` idempotent against the restored schema, which is the only place
  that claim is tested against a restored schema rather than a migrated one
- the real Next.js server built and started against the container, and asked to
  serve a request

and prints the wall clock for each phase. `npm run restore:drill -- --url ...`
runs the same thing by hand; `--file <artefact>` restores from local media with
no AWS credentials at all, which is both the offline-recovery path and the way
to exercise the script without production access.

**Measured RTO: 15.6s**, database only, from artefact to migrated schema. That
figure predates the roles phase and the privileges in the dump; the next
scheduled run reports the current one, and the phase breakdown the drill prints
now has a `roles` line of its own.

That is the first scheduled run of this drill, 2026-08-31T09:31Z, which is the
number this paragraph was reserved for. It restored the newest production
artefact onto a runner holding nothing of SquareUP's: actors 42, projects 6,
issues 255, statuses 54, events 11770, every restored table carrying a content
digest, every attachment body matching its recorded size (5 attachments, 5 KB,
0 wrong), `db:migrate` idempotent against the restored schema, and the real
Next.js server built and answering `GET /` with a 307 on the restored data.

Three runs of the same commit have now landed between 11.8s and 15.6s, on both
runners in the pool, so treat ~15s as the figure and the spread as noise rather
than signal.

**What it is not.** It stops at a migrated schema. Standing up an app host, DNS
and secrets is not in it, so the whole-service RTO is larger and is not measured
anywhere yet.

The earlier figure here, 1.5s for a 107 KB dump across two throwaway containers
on 2026-08-28, was a proof of the machinery rather than an RTO. Corrupted
artefacts (attachment bodies emptied, then the attachments table emptied) failed
the drill then, which is the property that made the machinery worth trusting.

## Key custody

`SQUAREUP_BACKUP_KEY` is the single point of failure in this whole design: lose
it and every artefact is noise. A second copy therefore lives offline, outside
the deploy secret store, held by Matt.

A second copy raises its own question: is the copy in the safe still the key the
bucket was written with? Answering by restoring is slow, and answering by
comparing the keys means two people handling a key. So each key has a **check
value**: eight hex characters, an HMAC of a fixed public label under the key. It
reveals nothing, and it is safe to say out loud, paste into a ticket, or write
on the envelope the offline copy lives in.

```bash
npm run backup:key-check                     # the key the deploy uses
npm run backup:key-check -- <64-hex>         # the copy from the safe
```

Two values that match mean the offline copy is current. Two that differ mean the
key was rotated and the offline copy opens only the artefacts written before it.

Every uploaded object now carries its key's check value in S3 metadata, so an
artefact says which key opens it. Without that, a rotation leaves the bucket
holding artefacts under two keys with nothing to tell them apart, and the only
symptom is an opaque `unable to authenticate data`. `scripts/restore.mjs` and
the drill both turn that failure into a diagnosis naming both check values.

**On rotation:** artefacts already in the bucket stay encrypted under the old
key. Keep the old key in custody until the last artefact written under it has
aged out (35 days for daily, 400 for monthly), not merely until the new key is
deployed.

## Where the secrets are

All in Doppler `squareup/prd`, deploy-time only, never on the site:

| Name | What |
|---|---|
| `SQUAREUP_MIGRATION_URL` | owner connection string, used to dump and to restore. Session mode (pooler host, port 5432), never the transaction pool on 6543: `scripts/backup.mjs` refuses 6543 before connecting (#309, the 2026-09-24 outage). The connection budget it spends from, and the alarm on it, are `docs/CONNECTIONS.md` (#310) |
| `SQUAREUP_BACKUP_KEY` | 32 bytes hex, the AES-256-GCM key. **Lose this and every backup is noise.** |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION` | only with `SQUAREUP_BACKUP_BACKEND=s3`; the account is locked out (#432) and the NAS `backup.env` no longer carries them |
| `SQUAREUP_KEY_SQUAREUP_COPPER_15` | the reporter's API key |

The bucket itself is declared in `infra/backups-config.mjs` and reconciled by
`npm run infra:apply`; `npm run infra:check` reports drift.

## Restoring

Read this whole section before typing anything.

**Look first.** Restore beside production, not over it:

```bash
doppler run -p squareup -c prd -- node scripts/restore.mjs daily/2026-08-26-08-30-00.sql.gz.enc --into squareup_restore_x
```

That creates `squareup_restore_x` with everything in it and prints row counts.
Inspect with `psql`, compare, decide. Drop it when done:
`drop schema squareup_restore_x cascade`.

No `--roles` on this one: the roles already exist on this database, and applying
a cluster dump to it would be the one part of a restore that reaches outside the
schema you are inspecting. See **Roles and grants**.

An `hourly/` key works anywhere a `daily/` one does, and is usually what you
want: it is at most an hour old. Which prefixes count as bucket keys is derived
from `infra/backups-config.mjs`, so a new tier cannot be forgotten here. The
`.roles.sql.gz.enc` sibling is a bucket key by the same rule.

**Replace production.** Only after looking:

```bash
doppler run -p squareup -c prd -- node scripts/restore.mjs daily/<stamp>.sql.gz.enc --into squareup --yes-replace-production
```

This drops the live schema and rebuilds it inside one transaction. The app
will error for the duration (about a minute). The app role's grants come back
with the schema, because the dump carries them now (#193). They used to come
back only because the live `alter default privileges` entries outlive a dropped
schema, which is true on this database and is not true on a fresh cluster, where
the same restore produced tables the app could not read. If anything looks wrong
afterwards, re-run `npm run db:migrate`, which is idempotent.

A local file works in place of a store key.

**The local store is the store (#432).** `restore.mjs` and the drill read from the
configured store, so on the NAS, or on any machine with a copy of the directory
and `SQUAREUP_BACKUP_LOCAL_DIR` pointed at it, the keys are the same
`daily/<stamp>.sql.gz.enc` paths used above. `latest` stands for the newest data
artefact of any tier:

```bash
SQUAREUP_BACKUP_LOCAL_DIR=/path/to/local node scripts/restore.mjs latest --into squareup_restore_x
```

and the restore drill picks the newest local artefact the same way, then fetches
its roles sibling from the same directory. An absolute or relative file path still
works as a file (`--file` on the drill, `./x.enc` on restore). It needs no AWS at
all.

## Listing what exists

Local store: `ls -l /volume1/docker/squareup-backup/local/{hourly,daily,monthly}`
on the NAS. With the s3 backend:

```bash
doppler run -p squareup -c prd -- node -e "
import('@aws-sdk/client-s3').then(async ({S3Client, ListObjectsV2Command}) => {
  const r = await new S3Client({region:'us-east-1'}).send(new ListObjectsV2Command({Bucket:'squareup-backups-473724155364'}));
  for (const o of r.Contents ?? []) console.log(o.LastModified.toISOString().slice(0,16), (o.Size/1048576).toFixed(1)+'MB', o.Key);
})"
```

## What this is not

Not point-in-time recovery. An hourly dump loses up to an hour. That is the
floor, and it is a floor the schema did not have before. PITR comes with #2,
SquareUP's own database on a paid tier, which this makes safe to attempt.

## Restoring to a different system entirely (fully internal)

Researched and verified against the source on 2026-08-27 (Matt asked what it
would take to run SquareUP with no Supabase, no Netlify, nothing external).
The answer is small, because the app has no provider dependencies:

- **No supabase-js anywhere.** The app talks plain `pg` (src/lib/db.ts), and
  the only required connection is `SQUAREUP_DATABASE_URL`. Any Postgres 17 works
  for the restore. One caveat, measured on 2026-08-28: `db/001_init.sql` ends
  with `revoke all on schema squareup from anon, authenticated`, which are
  Supabase's roles, so building the schema **from empty** on a plain Postgres
  fails with `role "anon" does not exist` until you `create role anon; create
  role authenticated;` first. That is now covered too: `anon` and
  `authenticated` are in the globals artefact, so applying it before the data
  (`--roles`, below) leaves a plain Postgres able to run the migration from
  empty as well as to take the restore.
- **Attachments live inside Postgres** (`squareup.attachments.data`), so the
  hourly dump contains the entire system: tickets, chat, keys, files.
- **The whole env surface is five variables:** `SQUAREUP_DATABASE_URL`,
  `SQUAREUP_DB_POOL_MAX`, `SQUAREUP_SESSION_SECRET`, `SQUAREUP_PUBLIC_URL`,
  `SQUAREUP_GITHUB_WEBHOOK_SECRET`. Auth is its own sessions and passwords, no
  external IdP.

### Recipe: one LAN box, three pieces

1. **Postgres 17** (match the dump version):

```bash
docker run -d --name squareup-pg   -e POSTGRES_PASSWORD=<pw>   -v squareup-pg:/var/lib/postgresql/data   -p 127.0.0.1:5432:5432 postgres:17
```

2. **Restore the backup with the existing tool**, pointed at the local DB. It
fetches from S3, decrypts the AES-256-GCM envelope, restores, and prints row
counts, the same verification the backup job runs:

```bash
doppler run -p squareup -c prd --   SQUAREUP_MIGRATION_URL='postgres://postgres:<pw>@127.0.0.1:5432/postgres'   node scripts/restore.mjs daily/<stamp>.sql.gz.enc --into squareup --roles daily/<stamp>.roles.sql.gz.enc
```

`--roles` is not optional here, and this is the path that proves why (#193). A
box that has never run SquareUP has none of its roles, and the dump grants to
`squareup_app` on every table, so without it the restore stops on the first
grant. With it, the roles arrive first and the app role comes back able to read
and write what was restored.

Doppler only supplies the AWS credentials and `SQUAREUP_BACKUP_KEY`. For a
zero-external-dependency restore, the encrypted artefact, its roles sibling and
the key on offline media work identically.

3. **The app behind nginx.** SquareUP is server-rendered Next.js, so nginx
fronts the node server for TLS rather than serving files:

```bash
npm ci && npm run build
SQUAREUP_DATABASE_URL='postgres://postgres:<pw>@127.0.0.1:5432/postgres' SQUAREUP_SESSION_SECRET=<secret> SQUAREUP_PUBLIC_URL='https://squareup.lan' npm start   # node on :3000
```

nginx is a stock `proxy_pass http://127.0.0.1:3000` on 443 with an internal
certificate.

### What changes when it is internal

- **GitHub webhooks stop arriving** (code-links, ticket-close events): a
  LAN-only host is unreachable from GitHub. Either keep one inbound tunnel for
  `/api/v1/webhooks/github` or accept manual code-links.
- **Every agent points at a new hostname:** one env change in the loop scripts.

The fresh-instance drill above executes exactly this recipe end to end, weekly
and on demand. For a fully offline rehearsal, hand it the artefact and the key
directly and it will never reach for AWS:

```bash
SQUAREUP_BACKUP_KEY=<key from custody> \
  node scripts/restore-drill.mjs --url 'postgres://.../postgres?sslmode=disable' \
  --file ./2026-08-28-08-30-00.sql.gz.enc
```

The roles sibling beside it on the same media is picked up without a second
flag, since it is the same filename with one more word in it. `--roles-file`
overrides that, and `--allow-no-roles` is how you rehearse against media from
before #193 on purpose rather than by accident.
