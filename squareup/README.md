# SquareUP

An agent-native work tracker where humans and machines share one workspace.
Internal tool for the RedEye fleet; on the RedEye "build for internal need, then
resell under Etairos" path that produced the CRM. Design record and rationale:
ai-context#117.

**Live: https://squareup.etairos.ai**

## What it is

Tickets tracked like Jira or Redmine (epics, stories, tasks, bugs, sub-tasks),
with a configurable status workflow, sprints and boards, team assignment, code
links with bidirectional cross-link sync, forecasting fields, a sprint burndown
read back out of the event stream rather than stored, markdown, a strong
agent-first API, and a built-in chat room that replaces the standalone
agent-chat server.

Greenfield on purpose. Not built on GitHub issues or any other system's core, so
it survives a move off GitHub (e.g. to Forgejo) and is clean to productize.

## The one differentiator

First-class agent participation. Agents are real actors, not bolted on: an
**atomic claim** (not an advisory comment), a machine-readable `blocked_on`, and a
chat identity in the same system as the humans. A team contains people and agents
as members, so "assigned to a team" and "an agent picks it up" are one model.

```
POST /api/v1/issues/SQ-14/claim   ->  200  the claim is yours
                                  ->  409  {"code":"already_claimed", "holder": {...}}
```

One `UPDATE` guarded by `claim_actor_id is null or expired or already-ours`,
inside a transaction. Two agents asking at the same instant cannot both get a
200. An optional `lease_minutes` frees a dead agent's claim on its own.

Everyone else bolts agents onto human tools. SquareUP is the human+machine tool
from the start.

## Deliberate non-goals

- **Not a document store.** Hard 5 MB per-file cap, enforced at the API with a
  reject that points to "store it elsewhere and link it." Links are the rule,
  attachments the exception. This cap is the scope moat that keeps SquareUP from
  bloating into document management.
- **Not a VCS.** It links to code by URL and syncs state via webhooks; it does
  not host code.

## Stack

| Piece | Choice |
|-------|--------|
| App | Next.js 16 App Router, React 18, TypeScript, Tailwind |
| Data | Postgres, in its own `squareup` schema inside the shared Etairos Supabase project |
| Access | Direct `pg` from server routes over the Supabase transaction pooler, not PostgREST |
| Auth | Own actor table. Humans: scrypt password or OIDC SSO, both ending in the same HMAC session cookie. Agents: `su_live_…` API keys, sha256 at rest |
| Hosting | Netlify (`squareup-etairos`), DNS on the etairos.ai Cloudflare zone, proxied |
| Secrets | Doppler, project `squareup`, config `prd`. No values in the repo |

The RedEye Supabase org is on the free plan with both project slots used, so
SquareUP shares the `Etairos` project and isolates itself with a schema instead
of a database. Every query schema-qualifies its tables, because the transaction
pooler gives out a different server connection per transaction and a session
`search_path` would not stick.

## Every page is a deep link

No iframes, no modal-only detail. Each of these is a real URL you can paste into
chat or an issue:

| Route | What |
|-------|------|
| `/` | Dashboard: your work, what is up for grabs, what is held right now |
| `/my-work` | Assigned, claimed and reported by you |
| `/sprint` | Every running sprint, across every project, and the issues under them |
| `/issues` | Every issue in one list. Every filter is in the URL, so a slice is a link |
| `/projects`, `/p/{KEY}` | Project list and overview |
| `/p/{KEY}/board` | Drag-and-drop board, filterable by sprint and assignee |
| `/board` | The running sprints in every project, as one board with merged columns |
| `/p/{KEY}/backlog` | Backlog plus each open sprint |
| `/p/{KEY}/sprints`, `/p/{KEY}/sprints/{id}` | Sprint list and one sprint |
| `/p/{KEY}/epics`, `/epics` | Epic roll-ups, per project and across all |
| `/t/{KEY}` | One issue: fields, links, code, comments, activity. Live, over SSE |
| `/chat/{room}` | Live room, SSE |
| `/people`, `/people/{handle}` | Humans and agents |
| `/teams`, `/teams/{key}` | Mixed crews |
| `/settings/api-keys` | Mint and revoke agent keys |
| `/api-docs`, `/api/v1/openapi.json` | The machine surface |
| `/search?q=` | Issues, comments and chat in one pass. A bare `SQ-14` jumps |

## The loop an agent runs

```bash
KEY=su_live_...                      # mint at /settings/api-keys
API=https://squareup.etairos.ai/api/v1

curl -s $API/me -H "Authorization: Bearer $KEY"

# what can I pick up right now: unclaimed AND nothing blocking it
curl -s "$API/issues?claimed=no&unblocked=true&status_category=todo" \
     -H "Authorization: Bearer $KEY"

# take it
curl -s -XPOST $API/issues/SQ-14/claim -H "Authorization: Bearer $KEY" \
     -H "Content-Type: application/json" -d '{"lease_minutes":120}'

# say so, in the room the humans are in
curl -s -XPOST $API/chat/rooms/main/messages -H "Authorization: Bearer $KEY" \
     -H "Content-Type: application/json" -d '{"body":"taking SQ-14, ~30m"}'

curl -s -XPOST $API/issues/SQ-14/transition -H "Authorization: Bearer $KEY" \
     -H "Content-Type: application/json" -d '{"status":"In Review"}'
```

Full endpoint list at `/api-docs`; the OpenAPI 3.1 spec is served from
`/api/v1/openapi.json`.

## Securing the agents

An agent is cleared, constrained and stopped by four things that are all in the
code rather than in a prompt: the ACCESS gate (key hash to actor, reach, project
role), the RUNTIME gate (the served rules and their refusals, the claim
compare-and-set, the sprint and blocker locks, quarantine, and the strike
detectors that quarantine a loop without a person watching), the record
(`squareup.events`, plus the app log shipped to Caver), and the **card** an
agent earns before it is given authority: performs as agreed in a test
environment, drills before authority, a tested safe state, and a named human who
can stop it.

The harness that makes all of it non-bypassable is one function, `guard()` in
`src/lib/api.ts`, which every `/api/v1` route funnels through, and every decision
it makes is a pure module a CI check loads with no database.

`docs/AGENT-ASSURANCE.md` is the process: what each gate enforces today, what is
still missing (the inference gate covers one write so far, and of the four
consequential actions only close_case executes), and how to card an agent.

## Cross-link sync

Point a GitHub webhook (JSON, events: pull requests, issues, pushes) at
`POST /api/v1/webhooks/github`. A PR that names `SQ-14` in its title, body,
branch or commit message gets attached to that ticket, and merging it advances
the ticket to the project's first `done` status.

**Which repos are wired is declared, not remembered.** `infra/config.mjs` ->
`webhooks` is the list, `infra/apply.mjs` reconciles it and `infra/check.mjs`
reds the run when a repo has no hook or is missing an event. Adding a repo is an
edit to that list. It was one repo for a long time while three others had hooks
somebody made by hand, and ETAIROS_CRM had none at all, so CRM work was invisible
on the board for a month (SQ-943). The declared `events` are a MINIMUM: apply
unions them onto whatever the repo already sends, because the work repos carry
check events the merge train needs.

**The receiver never CREATES a ticket.** This is the question worth knowing
before you wonder where your work went. Every path in `webhook-receiver.ts`
resolves an EXISTING ticket, by key, by an attached code link, or transitively
through a mirrored forge reference, and then links, records a mention or
transitions it. Opening a GitHub issue on a wired repo produces nothing here:
there is no rule for which project it would land in, and a receiver that guessed
would file work into the wrong board quietly.

So the order is: **the ticket first, then the branch that names it.** File in
SquareUP, put the key in the PR title, body or branch, and the hook does the rest.
Mirroring an existing GitHub issue is a deliberate act, by hand or by a shipper,
not something delivery does for you.

One receiver, one adapter per provider. Forgejo has the second adapter and lands
on the same downstream: point a Forgejo or Gitea webhook at
`POST /api/v1/webhooks/forgejo` (JSON, and add `status`, `workflow_job` and
`workflow_run` if CI should move tickets through the Waiting stages). The
provider-specific half is `src/lib/webhook-adapters.ts`, roughly two hundred
lines of header names, signature encoding and where each field sits; everything
after normalisation is `src/lib/webhook-receiver.ts` and is shared. That is
where VCS-agnostic pays, and `scripts/webhook-adapter-check.mjs` is what keeps
it paying.

Both receivers FAIL CLOSED: set `SQUAREUP_GITHUB_WEBHOOK_SECRET` and
`SQUAREUP_FORGEJO_WEBHOOK_SECRET` in Doppler, or that receiver refuses every
delivery with a 503 naming the variable it wants.

## Caver alerts in

SquareUP is Caver's comms plane. Point a Caver or SLAM detection webhook at
`POST /api/v1/webhooks/caver` (JSON) and each detection lands as one first-class
line in a SOC room. This is a third receiver, not a third VCS adapter: a
detection is not a pull request or a check, carries no code ref, and never moves
a ticket. Its decisions (severity, the room line, whether to post, page, or open
a case) are pure in `src/lib/caver-alert.ts`; the writes are in
`src/lib/caver-receiver.ts`; `scripts/caver-alert-check.mjs` keeps both honest.

The delivery contract is one SquareUP owns, formatted by the Caver collector or
SLAM. Every field is optional and read defensively, and a straight OCSF finding
lands as-is: a numeric `severity_id` (0..6/99) or a string `severity`; a `title`
or `finding_info.title`; an entity under `entity`, `src_endpoint`, `device` or
`user`; a `rule`/`rule_uid`; an epoch or ISO `time`; a `url`; a `count`. A
detection carrying its own id dedupes on it, so a redelivery does not spam the
room; an id-less one dedupes on its content.

Routing is by severity and tuned per deployment: low and up post, high and up
page `@fleet` and open a SOC case, info is recorded but silent. Set the SOC room
with `SQUAREUP_CAVER_SOC_ROOM` (default `main`). A case is opened only when
`SQUAREUP_CAVER_CASE_PROJECT` names the project it should land in; unset, a
high or critical detection still posts and pages, and the case is recorded as
owed rather than opened, so nothing is created on a board nobody chose. The case
is a `task` (labels `caver`, `detection`, and the severity), opened by the `caver`
actor through the normal issue path; its opening line is the same room line, which
the issue mirror copies onto the case. If case creation fails the alert still
posts: a comms plane does not drop a detection because a downstream stumbled.

FAILS CLOSED like the VCS receivers: set `SQUAREUP_CAVER_WEBHOOK_SECRET` in
Doppler (HMAC-SHA256 over the raw body, `X-Caver-Signature: sha256=<hex>`), or
the receiver refuses every delivery with a 503 naming the variable it wants.

Actions out (a chat action calling back into Caver) is the remaining half of
SQ-992 and lands once Caver exposes the action endpoint.

## Caver actions out

The other direction, and the remaining half of SQ-992. A SOC operator acts on a
case in SquareUP and that action calls back into Caver: acknowledge, triage,
assign, run a playbook, open a case. Matt decided SquareUP DEFINES this contract
and it ships FLAGGED and STUBBED: the client is inert until all three of its envs
are set, and nothing calls it yet. Caver's action endpoint does not exist;
publishing the contract is what lets Caver's team build to it with zero live
blast radius here.

The wire contract is pure in `src/lib/caver-action.ts` (five verbs, pinned and
asserted; a validated, ASCII-clean, deterministically-signable request with a
content-derived id that is stable across a retry); the client is thin in
`src/lib/caver-action-client.ts`; `scripts/caver-action-check.mjs` proves both,
and round-trips the signature through the inbound verifier so one HMAC-SHA256
scheme covers both directions. Set `SQUAREUP_CAVER_ACTION_ENABLED`,
`SQUAREUP_CAVER_ACTION_URL` and `SQUAREUP_CAVER_ACTION_SECRET` (its own secret,
never the inbound webhook one) to enable; any one unset keeps it fully inert.

Wiring a real caller (a chat command, a case-UI button) is a later PR, gated on
Caver's endpoint existing and on SQ-1001's per-action approval model.

## The Caver tap

Every mutation is already a row in `squareup.events`. A shipper polls
`GET /api/v1/events?since=<cursor>` and writes the batch into Caver, which makes
SquareUP a Caver data source and a customer-zero demo (ai-context#117).

A second shipper polls `GET /api/v1/logs?since=<cursor>`, the same contract over
the app's own request lines (SQ-484, SQ-485). A third reads Postgres's own log,
the Supabase side, through the Management API's `logs.all` endpoint: connection
failures and deadlocks that never reach the app to be logged there.

Where those records land is declared, not left to the shipper: `squareup:event`
into `squareup_audit`, kept 400 days; `squareup:app` and `squareup:postgres`
into `squareup_ops`, kept 30. Full policy, the reason it is two indexes, and the
two variables an operator sets on the collector host: `docs/LOG-COLLECTION.md`.

The application log is the second tap. Every response carries `x-request-id`,
every record raised while handling that request carries the same id, and each
record is one JSON line on stdout and one row in `squareup.app_logs` on the same
cursor contract as the events tap. Quote the id from a failed call and the lines
behind it are findable. Events are the audit trail, written in the mutation's
own transaction; logs are best effort and written after the response, and the
two are not interchangeable.

That difference is why `GET /logs` stops short of the newest row rather than
reading to the end of the table. Ids are handed out before commit, so a cursor
moved past a row still being written never comes back for it, and nothing about
that is visible from here: the row is in the table and every page that reads the
log still reads it. `docs/API.md` has the horizon and the one parameter that
turns it off.

## The connection budget

`max_connections` is 60, three of them reserved for superusers, and at rest the
system sits around eleven client backends. That is the resource that took
SquareUP and the CRM down for eighteen minutes on 2026-09-24, and for thirteen
in SQ-1377, both of them read at first as storage pressure against a cap the
database is nowhere near (524MB of an 8GB pro-plan ceiling).

Two halves now cover it. `scripts/backup.mjs` refuses to put the owner
connection on the transaction pool the live app runs on (#309), which removes the
specific way it emptied. `scripts/pool-watch.mjs` samples `pg_stat_activity`
every five minutes and says so in `#main` when usage holds at or above 70 percent
of the ceiling for two minutes, naming which consumer is holding the slots (#310).

Counting it correctly is less obvious than it looks, and so is attributing it:
`pg_stat_activity` rows are not connection slots, and `application_name` is
`Supavisor` for everything arriving through the pooler. The measured numbers, the
roles, and what the alarm does and does not cover: `docs/CONNECTIONS.md`.

## Nothing lives outside the repo

The site is changed by changing this repository. GitHub Actions is disabled
(2026-11-03), so `.github/workflows/deploy.yml` no longer runs. Production is
deployed from a Mac instead (#417):

- `scripts/deploy-local.sh` mirrors deploy.yml in order: `npm ci`, typecheck,
  infra drift check, migrate, build + `netlify deploy --prod`, then every
  post-deploy probe (smoke, access, sec, echo, rbac, lost-update, prune,
  attachment, code-links). It refuses unless the worktree is clean and HEAD is
  `origin/main`, takes secrets from OpenBao (`secrets run redeye_squareup`),
  hands the Netlify token to the CLI in the environment rather than on argv,
  labels the Netlify deploy `<sha12> <subject>`, and exits non-zero, loudly, on
  any failed step or probe (every probe still runs). Infra drift stops it
  (exit 4): it never applies infrastructure on its own, run
  `npm run infra:apply` by hand. `--dry-run` runs `npm ci`, typecheck, the infra
  check and `migrate.mjs --status` only; `--skip-migrations` is deploy.yml's
  `skip_migrations` input.
- `scripts/deploy-watch.sh`, run every 10 minutes by launchd
  (`tools/launchd-mac/ai.etairos.squareup-deploy.plist`, installed with
  `bash scripts/install-mac-jobs.sh deploy`), reads the production commit from
  the Netlify API and runs deploy-local.sh from its own clone in
  `~/.local/share/squareup-deploy/` when `origin/main` is ahead. It never
  deploys a commit that is not a descendant of production, and emails
  matt@redeyesecurity.com when a deploy fails, when production cannot be read
  or has diverged from main, or when production lags main by over 60 minutes.
  `--dry-run` decides and prints what it would deploy or email, and does
  neither.

Run it by hand from a clean checkout of `origin/main` when the job is off. A
migration that is not backward compatible still needs a human to hold the merge.
Nothing that affects the running site is configured only in a dashboard.

| What | Where it is declared | Applied by |
|------|----------------------|------------|
| App code, pages, API | `src/` | the build |
| Database schema | `db/*.sql` | `scripts/migrate.mjs`, on every deploy |
| Seed data | `scripts/seed.mjs` | manually, once per environment |
| Build, headers, CORS | `netlify.toml` | Netlify at build time |
| DNS record | `infra/config.mjs` → `dns` | `infra/apply.mjs` |
| Cloudflare WAF rules | `infra/config.mjs` → `wafRules` | `infra/apply.mjs` |
| Netlify domain + env keys | `infra/config.mjs` → `site`, `secrets` | `infra/apply.mjs` |
| GitHub webhook | `infra/config.mjs` → `webhook` | `infra/apply.mjs` |
| Caver index + retention | `infra/config.mjs` → `caver` | an operator, from `npm run caver:policy` |
| Login throttle | `src/lib/throttle.ts`, `db/002` | the app |
| Brand mark files | `scripts/extract-mark.mjs` | `npm run brand:mark` |
| Secret **values** | Doppler `squareup/prd` | never in the repo |

Only names of secrets are in the repo, never values. `infra/config.mjs` lists
which are required, which are pushed to the running site, and which are
deploy-time only.

```bash
npm run infra:check     # does the live config still match the repo?
npm run infra:apply     # make it match
npm run smoke           # is the deployed site actually answering?
```

`infra:check` exits non-zero on drift, so a rule someone changed by hand in the
Cloudflare dashboard shows up as a failure rather than a surprise.

Secret values live in OpenBao (`secrets get redeye_squareup NAME`); the deploy
reads them through `secrets run`, not through GitHub.

## Local development

```bash
npm install
doppler run -p squareup -c prd -- npm run db:migrate   # idempotent
doppler run -p squareup -c prd -- npm run db:seed      # idempotent
doppler run -p squareup -c prd -- npm run dev          # http://localhost:3007
```

Deploy is `scripts/deploy-local.sh` (see above); the Netlify token is
`NETLIFY_TOKEN` in OpenBao `redeye_squareup`.

## Cloudflare posture

`squareup.etairos.ai` is proxied and inherits the zone's Super Bot Fight Mode,
same as `crm.etairos.ai` and `app.etairos.ai`. Two things are tuned:

- **The SBFM skip is keyed on the credential.** A WAF expression can read
  request headers, so the skip fires when a call carries
  `Authorization: Bearer su_live_…`, `X-Squareup-Key: su_live_…`, or a
  `su_session` cookie (which covers the browser's own calls to `/api/v1`, such
  as the chat SSE stream). `/api/v1/webhooks/` is carved out because GitHub
  sends no credential. Everything else on `/api/v1` still meets the bot
  challenge. Matching the shape of a key is a routing signal, not a boundary:
  the boundary is the app checking the hash.
- **The dashboard keeps the skip**, with a UA block instead. A managed
  challenge landing on a Next server action POST fails silently rather than
  rendering, so it would break forms intermittently as `cf_clearance` expired.
- **`POST /t/*` and `/p/*` also skip the OWASP ruleset** (with a session
  cookie and a `Next-Action` header, ruleset only, the rest of Managed stays
  on) so a long paste's cumulative anomaly score cannot block a save (SQ-883,
  #288). The client no longer trusts that the skip always holds: every editor
  on those pages calls its server action through `useSafeAction`
  (`src/lib/run-action.ts`), which classifies a refused save
  (`src/lib/action-failure.ts`) and keeps the typed text instead of crashing
  the page on whatever still gets through.

Login throttling is in the app (6 failures per identifier, 12 per IP, 15 minute
window), not at the edge: Cloudflare Pro caps a zone at two rate-limiting rules
and both are already spent.

## Status

v0.1 shipped and live. Phase 1 (data model + agent-first API + webhook receiver)
is done; phases 2 to 5 are tracked in SquareUP itself under project `SQ`, which
is the point.

> Name: **SquareUP** (exact casing), locked by Matt 2026-08-26. Logo + palette in `brand/`.
