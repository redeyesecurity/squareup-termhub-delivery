# Self-hosting SquareUP (SQ-994)

SquareUP ships inside the Caver product as a self-hostable build a customer runs
beside their own Caver, against their own Postgres. It is UNGATED: no license, no
key, no SKU (Matt, 2026-09-15). This is the deployment isolation model, one
tenant per deployment; multi-tenant hosting (many customers on one instance) is
SQ-985 and separate.

## Quick start (Docker Compose)

```
cp .env.example .env    # then edit the values below
docker compose up -d --build
```

Open https://<SQUAREUP_HOST> and sign in as the admin you set. Plain http is
not served at all: there is no http listener and no redirect, https is the
only socket. The first start mints a self-signed certificate, so the browser
warns once (see TLS).

Required environment (compose reads these from your shell or `.env`):

- `SQUAREUP_SESSION_SECRET` a long random string (sessions are signed with it).
- `SQUAREUP_DB_PASSWORD` the Postgres password compose creates the db with.
- `SQUAREUP_ADMIN_HANDLE` / `SQUAREUP_ADMIN_PASSWORD` the first-run admin. The
  password seeds only when the actor does not exist; it is NEVER reset on a
  later start, so changing it in the UI sticks.
- `SQUAREUP_HOST` the name (or IP) SquareUP is reached at; `SQUAREUP_PUBLIC_URL`
  defaults to `https://<SQUAREUP_HOST>`.

Optional: `SQUAREUP_DB_POOL_MAX` (default 10 here), `SQUAREUP_PORT` (host
port for https, 443 by default; a box that keeps 443 for itself, a Synology NAS
with DSM say, sets 8443 and `SQUAREUP_PUBLIC_URL=https://<host>:8443`),
`SQUAREUP_ADMIN_NAME`, `SQUAREUP_ADMIN_EMAIL`.

## What the container does on start

`docker-entrypoint.sh` runs three idempotent steps, then serves:

1. `self-host-bootstrap.mjs` creates the `anon`, `authenticated` and
   `squareup_app` roles. `db/001_init.sql` ends by revoking from `anon` and
   `authenticated` (Supabase's built-in roles); a from-scratch Postgres has
   neither, so they are created first or migration 001 fails. This cannot be a
   migration, because 001 is the migration that needs them.
2. `migrate.mjs` applies `db/*.sql` in order.
3. `self-host-seed.mjs` creates the one admin actor if it is missing, and the
   `main` chat room (the migrations seed only `sandbox` and `quarantine`).

## TLS

The app terminates TLS itself (`scripts/self-host-server.mjs`, an
`https.Server` in front of Next's request handler). There is no plain-http
listener and nothing to redirect: http is not served (#261).

The certificate lives in the `squareup-tls` volume (`/app/tls/cert.pem` and
`key.pem`). On the first start `docker-entrypoint.sh` mints a self-signed pair
for `SQUAREUP_HOST` (SAN for that name or IP, plus localhost), valid ten years,
and logs its SHA-256 fingerprint; compare that fingerprint with the browser's
warning the first time, then trust it (or import `cert.pem` into the OS trust
store: `docker compose cp app:/app/tls/cert.pem .`). To use a real certificate,
copy your `cert.pem` and `key.pem` into the volume and restart; the entrypoint
only mints when the files are missing.

`SQUAREUP_PUBLIC_URL` is `https://<SQUAREUP_HOST>` (with the port when
`SQUAREUP_PORT` is not 443), and the app's session cookie is always `Secure`:
the server pins `X-Forwarded-Proto: https` on every request.

## Postgres TLS

The app pool's TLS is decided by `resolvePoolSsl` in `src/lib/db.ts` from the
connection string:

- No `sslmode` (the hosted default): verify the server against the pinned
  Supabase CA, `rejectUnauthorized: true`. Unchanged, strict, do not weaken it.
- `sslmode=disable` (what compose sets): TLS off, for a plain Postgres container
  on a private network.
- Any other explicit `sslmode`: encrypt without the CA pin
  (`rejectUnauthorized: false`), for your own TLS-terminating Postgres.

The migrator (`scripts/lib/restore-schema.mjs` `connectionFor`) reads the same
`sslmode` knob. The two default differently on purpose: a one-shot operator
connection is looser than a long-lived request-serving pool. Do not "fix" that
into false consistency.

## Webhooks and secrets

Every webhook receiver (github, forgejo, caver) FAILS CLOSED: unset its secret
and it refuses every delivery with a 503 naming the variable. If you want a
receiver live, set its secret yourself: `SQUAREUP_GITHUB_WEBHOOK_SECRET`,
`SQUAREUP_FORGEJO_WEBHOOK_SECRET`, `SQUAREUP_CAVER_WEBHOOK_SECRET`. Nothing here
defaults them open.

## SSO

Off until `SQUAREUP_OIDC_ISSUER`, `SQUAREUP_OIDC_CLIENT_ID`,
`SQUAREUP_OIDC_CLIENT_SECRET` and `SQUAREUP_OIDC_ALLOWED_GROUPS` are all set and
`SQUAREUP_PUBLIC_URL` is https. Until then `/api/auth/oidc/*` answers 404 and the
login page has no SSO button, so a partial configuration reads as none.

The provider needs a confidential client using the authorization code flow with
PKCE S256, redirect URI `<SQUAREUP_PUBLIC_URL>/api/auth/oidc/callback`. The ID
token must carry `acr` (exactly `mfa`, anything else is refused), a flat `groups`
list, `email`, `email_verified` and `preferred_username`. SquareUP requests only the
scopes `openid email profile`, so `groups` must come from a mapper on the client or
a default client scope, with group paths off so the names stay flat.
The server has to reach the issuer's discovery, token and JWKS endpoints, all on
the issuer's own origin.

Who gets in: somebody in one of `SQUAREUP_OIDC_ALLOWED_GROUPS` (exact,
case-sensitive) who maps to an existing active human actor. The mapping is
`SQUAREUP_OIDC_ACTOR_MAP` (`preferred_username=handle`, comma separated) when it
has an entry for them, with no fallback if that entry is wrong, otherwise the
actor with their email when `email_verified` is true. Nobody is auto-created and a
group never grants admin; create the actor first. Refusals are in the audit trail
as `login.failure` with `detail.via = oidc`.

SSO sessions last 12 hours, and removing somebody from the group takes effect at
their next sign-in. To cut somebody off at once, deactivate the actor, which every
request checks. Signing out of SquareUP does not end the provider's own session.

### Turning password sign-in off

`SQUAREUP_LOCAL_LOGIN_DISABLED=1` refuses `POST /api/auth/login` and takes the
form off the login page. Set it after somebody has signed in by SSO, because with
OIDC unconfigured it leaves no way in for a person. API keys and share links are
different paths and are not affected, and neither is the password column, so
removing the flag restores sign-in. Sessions already minted run to their expiry,
up to 30 days for a password session; rotating `SQUAREUP_SESSION_SECRET` ends them
all. The probes in `scripts/` that sign in with a password (`rbac-probe`,
`sec-probe`, `access-probe` and others) need the flag off on their target.

## A forge issue files its own ticket

An issue opened in a repo you nominate files a SquareUP ticket in the project
you nominate (SQ-1410). Two things have to be true, and neither defaults:

```
SQUAREUP_ISSUE_INTAKE_PROJECTS=redeyesecurity/caver-go=CAVER,redeyesecurity/caver-collector=CC
```

`owner/repo=PROJECT`, comma, semicolon or newline separated. There is no
built-in repo list: unset, or naming a repo you do not have, files nothing
anywhere. Then subscribe that repo's webhook to the **issues** event as well as
the ones it already sends, in the repo's Settings -> Webhooks; without it the
delivery never arrives and the setting alone does nothing.

A ticket is filed with no sprint and no assignee, so the rules'
work-the-active-sprint keeps it out of a worker's hands until somebody triages
it. It carries the issue in `external_ref` and `external_url`, which is what
makes a later PR saying `part of #3346` reach it. An issue closed or reopened
on the forge leaves a comment on its ticket and NEVER closes it: closing is
done-evidence and the sidecar's job. An issue somebody already filed a ticket
for by hand is matched rather than doubled, by `external_ref`, by
`external_url`, by an attached code link, or by the `GitHub: caver-go#3346`
line in its body.

## Alerts from Caver

SquareUP is the comms plane beside Caver: a detection Caver fires lands as one
line in a SOC room and, at high or critical, opens a case (SQ-992). The receiver
is `POST /api/v1/webhooks/caver`, and it fails closed: it verifies
`X-Caver-Signature: sha256=<hmac-sha256(body, secret)>` and refuses anything
unsigned, so set the secret before you point Caver at it.

On the SquareUP side (compose reads these from `.env`):

- `SQUAREUP_CAVER_WEBHOOK_SECRET` the shared HMAC secret. Empty = receiver off.
- `SQUAREUP_CAVER_SOC_ROOM` the room a detection posts to (default `main`).
- `SQUAREUP_CAVER_CASE_PROJECT` the project key a high/critical detection opens a
  case in (for example `SOC`). Empty = no case, the alert still posts and the
  case is recorded as owed.

On the Caver side, a `webhook` notify channel that signs (caver-go #4284) is
created over the scheduler API (caver-go #4287), secrets by vault reference:

```
# once: put the same secret in Caver's vault as vault:squareup/webhook-secret,
# and the receiver URL as vault:squareup/webhook-url
curl -X PUT "$CAVER/api/scheduler/notify/channels/squareup" \
  -H "Authorization: Bearer $CAVER_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"webhook","secret_ref":"vault:squareup/webhook-url",
       "signing_secret_ref":"vault:squareup/webhook-secret"}'

# prove it before a real detection does
curl -X POST "$CAVER/api/scheduler/notify/channels/squareup/test" \
  -H "Authorization: Bearer $CAVER_API_TOKEN"
```

Then attach the channel to the jobs or saved detections that should page it
(`channel_ref: "squareup"` in the job's alert actions). The test post arrives as
`rule_name: notify.channel.test`; it opens no case and pages nobody. It shows in
the SOC room once Caver sends it at `low` (caver-go #4304); at `info` SquareUP
records it in `webhook_events` (`below post threshold`) without posting, which
is still a verified delivery.

To check the receiver on its own, sign a sample by hand:

```
BODY='{"id":"t1","title":"Test detection","severity":"critical","rule_id":"r1","entity":"host-1"}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$SQUAREUP_CAVER_WEBHOOK_SECRET" | sed 's/^.* //')
curl -X POST http://localhost:3007/api/v1/webhooks/caver -H "Content-Type: application/json" \
  -H "X-Caver-Signature: sha256=$SIG" -d "$BODY"
```

## Acting on Caver from SquareUP

The other direction (#245): when a case that came from a Caver detection moves
to a Done status, SquareUP closes the notable in Caver with a verdict and a
note, links the case, and keeps the metadata current; a reopen reopens it, a
comment becomes a note, an assignment sets the owner. Set, in `.env`:

- `SQUAREUP_CAVER_API_URL` Caver's gateway, e.g. `https://caver.example:18088`
- `SQUAREUP_CAVER_API_KEY` a Caver API key with the `case_tool` role (mint it in
  Caver under Settings > API keys with exactly `read_slam_notables`,
  `edit_slam_notable`, `read_slam_incidents`, `edit_slam_incident`)
- `SQUAREUP_CAVER_SYNC_ENABLED=1`
- `CAVER_GATEWAY_CA_PEM_B64` when Caver's gateway uses its own CA: the PEM,
  base64 on one line

All three of the first are required together; a half-configured deployment
stays inert and says so in the logs.

## Dispatch

A Dispatch panel on the ticket page (#443): a maintainer, owner or admin picks
an agent actor, and SquareUP claims the ticket for it, posts an `@fleet` line in
the project room as it, and asks one OpenAI-compatible endpoint (termhub's
`/v1/chat/completions`, for one) to answer the ticket; the answer becomes the
agent's comment. **Off by default.** Set, in `.env`:

- `SQUAREUP_DISPATCH_ENABLED=1` the switch. Only `1`, `true`, `yes` or `on`
  turn it on.
- `SQUAREUP_DISPATCH_BASE_URL` the endpoint's base, e.g.
  `http://termhub.lan:8080/v1` (`/chat/completions` is appended; a URL that
  already ends in it is used as is). http or https, and no credentials in it.
- `SQUAREUP_DISPATCH_MODEL` the `model` name sent with every request.
- `SQUAREUP_DISPATCH_TOKEN` optional bearer token for the endpoint. Sent on
  the outbound `Authorization` header only; never returned, logged or stored.
- `SQUAREUP_DISPATCH_TIMEOUT_MS` optional, default 120000, clamped to
  1000..600000.

Enabled, base URL and model are required together; any one missing keeps the
route a 404 and the panel hidden. The call runs after the HTTP response, so a
slow model never holds the request. On a serverless host the function's own
time limit still applies to that work; a long-running server (this compose
file) has none.

## Shipping audit into Caver

The `shippers` service (#247, part of SQ-994/SQ-982) is a compose sidecar for
`scripts/caver-shipper.mjs`, `caver-app-shipper.mjs` and
`caver-postgres-shipper.mjs`: SquareUP's own audit trail, application log and
(when applicable) Postgres log, polled and pushed into your Caver's HELD
ingest. It replaces the launchd job the hosted deployment runs on a collector
host, so a self-host customer's audit lands in their Caver with nothing to
schedule.

It runs from `docker compose up` (no profile needed) but idles by default:
`scripts/self-host-shippers.mjs` checks `CAVER_HELD_URL` / `CAVER_HELD_TOKEN` /
`SQUAREUP_KEY_CAVER_SHIPPER` before every cycle and, missing any of them, logs
`shippers off: set CAVER_HELD_URL/TOKEN` (or names the missing key) and goes
back to sleep. No launchd, no cron: the container is the schedule, on a 5
minute cadence (`SQUAREUP_SHIPPER_INTERVAL_MS`), with per-shipper exponential
backoff (up to 8x the interval) on a run that fails, so one bad Caver token
does not hammer it.

To turn it on, set in `.env`:

- `CAVER_HELD_URL` your Caver's HEC-compatible ingest, e.g.
  `https://caver.example:18088`.
- `CAVER_HELD_TOKEN` the HELD ingest token (`docker compose exec caver cat
  /var/lib/caver/creds.env`, the `CAVER_HELD_TOKEN` field: NOT the first
  `CAVER_API_TOKENS` entry, that is a console bearer and 401s on ingest).
- `SQUAREUP_KEY_CAVER_SHIPPER` one SquareUP API key, read-only, shared by all
  three shippers (they all read this exact variable name; it is not
  per-shipper despite the shape `SQUAREUP_KEY_<NAME>` suggests elsewhere in
  this codebase). Mint it from a signed-in admin session, never from another
  key (`src/app/api/v1/keys/route.ts`: "a key may not mint a key," so
  revoking one leaked credential is the end of the incident):

  ```
  # sign in and capture the session cookie
  curl -sc /tmp/squareup.cookies -X POST https://<host>/api/auth/login \
    -H 'Content-Type: application/json' -H 'Accept: application/json' \
    -d '{"handle":"admin","password":"<SQUAREUP_ADMIN_PASSWORD>"}'
  # mint a read-only key
  curl -sb /tmp/squareup.cookies -X POST https://<host>/api/v1/keys \
    -H 'Content-Type: application/json' \
    -d '{"name":"caver-shipper","scopes":["read"]}'
  # -> {"plaintext":"...", ...}. Put it in .env as SQUAREUP_KEY_CAVER_SHIPPER.
  ```
- `CAVER_GATEWAY_CA_PEM_B64` if your Caver uses its own CA (same variable the
  "Acting on Caver" section above uses; shared by both integrations).

`caver-postgres-shipper.mjs` ships Postgres's own log through the Supabase
Management API, which only exists for a Supabase-hosted project. It is
skipped (logged once, not every cycle) unless `SQUAREUP_SUPABASE_PROJECT_REF`
and `SQUAREUP_SUPABASE_ACCESS_TOKEN` are also set; the bundled `db` service
(plain `postgres:17`) has no equivalent API and no substitute is shipped.

Health: the loop writes a heartbeat file on every cycle, shipping or idling;
the `shippers` service's healthcheck fails only if that file goes stale
(>15 min), which means the loop itself died, not that shipping is off.

## Retention purge

SQ-987 slice 2 (redeye_squareup#274). Retention policies and legal holds
(`/settings/retention`, admin only) decide how long messages, comments,
attachments and audit rows live; see `docs/AUDIT.md` "Retention and legal
hold" for the full model. **Off by default**: retention is opt-in, and so is
running the purge automatically. Set in `.env`:

- `SQUAREUP_RETENTION_PURGE=1` turns it on. The `shippers` sidecar (same
  service as the Caver shippers above, but this step is independent of
  whether Caver shipping is configured) then runs `scripts/retention-purge.mjs`
  for real, once a day, in the 03:00 local hour of the container, tracked in
  its own state file so a 5-minute cycle does not repeat it all through that
  hour.

Unlike the Caver shippers, which reach this deployment's own API,
`retention-purge.mjs` connects straight to Postgres
(`SQUAREUP_DATABASE_URL`, the same connection string the `app` service
uses), so no `SQUAREUP_KEY_CAVER_SHIPPER`-style API key is involved.

To run a purge by hand instead of waiting for 03:00 (e.g. right after
configuring a new policy, to see what it would do before trusting it):

```
docker compose exec shippers node --experimental-strip-types \
  scripts/retention-purge.mjs --dry-run
```

Drop `--dry-run` to actually delete. The hosted deployment (Netlify, no
built-in scheduler) documents the same script as an operator-run command;
see `docs/AUDIT.md`.

## Exports

SQ-987 slice 3 (redeye_squareup#280). eDiscovery/FOIA export bundles
(`/settings/exports`, admin only); see `docs/AUDIT.md` "eDiscovery and FOIA
export" for the full model. A small export runs inline on the request that
asked for it; anything over `SQUAREUP_EXPORT_SYNC_ROW_CAP` is queued.

- `SQUAREUP_EXPORTS_DIR` where zip bytes land. `docker-compose.yml` sets
  this explicitly to `/app/exports`, backed by its own `squareup-exports`
  volume, in BOTH the `app` service (a sync export is written by the
  request that asked for it) and the `shippers` service (a queued one is
  written here): the two must agree on this path, since a download
  streamed from `app` has to find a file `shippers` wrote, so it is spelled
  out in both rather than left to two services' defaults coincidentally
  agreeing. Left unset, the library default is `exports` under
  `SQUAREUP_SHIPPER_STATE` (default `/app/state`).
- `SQUAREUP_EXPORT_SYNC_ROW_CAP` (default 2000) the estimated-row threshold
  above which an export is queued instead of run inline.
- `SQUAREUP_EXPORT_INLINE_MAX_BYTES` (default 5 MiB) the per-attachment cap
  under which an attachment's bytes are embedded in the zip; over it, only
  its metadata (name, size, sha256, a database-internal `storage_key`) is
  written.
- `SQUAREUP_EXPORT_INLINE_TOTAL_MAX_BYTES` (default 50 MiB) the total inline
  budget across every attachment in one export.
- `SQUAREUP_EXPORT_DOWNLOAD_TTL_HOURS` (default 24) how long a minted
  download link is valid.
- `SQUAREUP_EXPORT_DOWNLOAD_ONE_TIME` (`1` to enable, unset otherwise) makes
  the first successful download the last one for that link; unset, a link
  works repeatedly until it expires.
- **`SQUAREUP_EXPORTS_RUN=1` turns queued-export processing on.** The
  `shippers` sidecar (same service as the Caver shippers and the retention
  purge above, independent of both) then runs
  `scripts/exports-run.mjs` every cycle, not restricted to one hour like the
  nightly retention purge: an export only reaches `queued` because an admin
  is actively waiting on it. **Off by default**, same convention as
  `SQUAREUP_RETENTION_PURGE`: a self-host deployment nobody wired an export
  cron into should not have this loop silently start writing zips to disk.

To run queued exports by hand instead of waiting for the next cycle:

```
docker compose exec shippers node --experimental-strip-types \
  scripts/exports-run.mjs
```

Depositing an export into Caver's Evidence Locker reuses the same Caver
sync envs as "Acting on Caver from SquareUP" and the audit anchor below
(`SQUAREUP_CAVER_SYNC_ENABLED`, `SQUAREUP_CAVER_API_URL`,
`SQUAREUP_CAVER_API_KEY`); with no `caver_case` named on the request, or
those unset, an export still completes and is downloadable, recorded
locally only.

## Evaluation stack (with-caver profile)

`docker compose --profile caver up` brings caver-go's single-box stack up
beside this SquareUP on the same compose network, pre-wired, for a
one-command evaluation:

```
cp .env.example .env    # SQUAREUP_CAVER_WEBHOOK_SECRET must be set to wire it
docker compose --profile caver up -d --build
```

What it adds, all under the `caver` profile so a plain `docker compose up`
never starts any of it:

- `caver-minio` / `caver-minio-init`: the Iceberg lake's object store, same
  shape as caver-go's own `deploy/docker/docker-compose.yml`.
- `caver`: caver-go's own image. No published image exists yet
  (`deploy/docker/README.md`: "publishing that image is a release step, not
  something this script does"), so this **builds from source** at
  `CAVER_GO_SRC` (default `../caver-go`, a sibling checkout). Point
  `CAVER_IMAGE` at a published ref instead to skip the build once one exists.
  Serves HTTPS with a self-signed cert (`CAVER_TLS_MODE=self-signed`) on
  `CAVER_HTTP_PORT` (default 18088).
- `caver-ca-init`: one-shot, waits for Caver's generated cert, writes it to a
  shared volume as both a base64 line (`CAVER_GATEWAY_CA_PEM_B64`'s shape) and
  a plain PEM. `docker-entrypoint.sh` picks the base64 form up on the app's
  *next* start if `CAVER_GATEWAY_CA_PEM_B64` is not already set in the
  environment; Caver's own startup takes minutes (health `start_period:
  420s`), well past this app's first boot, so after `caver-wire` finishes,
  `docker compose --profile caver restart app` picks up the CA pin for
  "Acting on Caver" (see above) if you want that direction wired too.
- `caver-wire`: one-shot. Signs in to SquareUP as the admin, mints a fresh API
  key (same "a key may not mint a key" reason as the shippers key above), then
  calls Caver's SquareUP app-store pack (caver-go #4387,
  `POST /api/slam/apps/squareup/enable`) with that key, this SquareUP's
  internal URL (`https://app:3007`) and `SQUAREUP_CAVER_WEBHOOK_SECRET`. One
  call creates Caver's vault entries, the `squareup` notify channel and the
  `squareup` ticketing destination; if the destination's TLS probes untrusted
  (expected: SquareUP's cert is self-signed, #261), it accepts the cert by
  fingerprint (`POST .../ticketing/destinations/squareup/tls/accept`), the
  same accept-on-first-use flow Settings > Ticketing uses. Idempotent past the
  first successful run (a marker on the `caver-wire-state` volume); remove
  that volume to re-wire from scratch.

`docker compose --profile caver down` leaves every named volume (`caver-run`,
`caver-minio-data`, `caver-ca`, `caver-wire-state`) in place; add `-v` to
actually delete the eval data.

**Verified in this environment (#247):** `docker compose config -q` and
`docker compose --profile caver config -q` both validate; the `squareup`
image builds and the `shippers` service correctly logs its "off" line with no
Caver envs set. Actually building and running the `caver` service itself (Go
toolchain, cgo/duckdb link) was not exercised here; the compose wiring and
`caver-wire`'s calls are written against caver-go's merged `#4387` route
(`internal/apps/squareup/squareup.go`, `cmd/slam/apps_squareup.go`) and
`#4355` (`cmd/slam/ticketing.go` `destinationTLS`), not run end to end.

## Upgrades and your data

The schema is idempotent (`create ... if not exists`) and additive, so pulling a
newer image and letting the entrypoint migrate preserves your rooms, projects,
issues and rules. Default content (the `fleet` team, the sandbox room, the
`caver` actor) is seeded with `insert ... where not exists`, so your edits are
not clobbered on upgrade. Your Postgres volume (`squareup-db`) is the record;
back it up like any database.

## Audit anchor

- `SQUAREUP_AUDIT_ANCHOR_OBJECT` the Caver object (`incident:INC-1` or `notable:<id>`)
  the audit chain head is deposited under every hour (SQ-987); empty keeps the
  anchor local. Needs the three Caver sync envs.
