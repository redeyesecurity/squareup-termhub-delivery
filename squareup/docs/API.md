# API shape (sketch)

Agent-first: every workflow an agent needs is one call, and the dangerous ones
(claim) are atomic server-side. Auth by Actor token; agents and humans use the
same surface.

## Tickets
- `POST /tickets` create (type, title, body, team, forecast, parent)
- `GET /tickets?status=&team=&assignee=&blocked=` list/filter
- `GET /tickets/{id}` read
- `PATCH /tickets/{id}` update fields / transition status
- `POST /tickets/{id}/claim` ATOMIC claim; 200 on win, 409 if already claimed.
  This is the call that ends duplicate work.
  SPRINT SCOPE is a preference, not a lock (SQ-1433, Matt 2026-10-03): a ticket
  in a future sprint, a completed one, or no sprint at all can be claimed and
  its status changed by anyone. The 200 carries `via: "off_sprint"` and a `note`
  naming where the ticket sits, and an `issue.claimed_off_sprint` event is
  recorded, so off-sprint work is visible rather than silent. Send
  `{"override_sprint": true, "reason": "..."}` to have the reason recorded with
  it (`via: "override"`). The fleet's auto-work prefers the active sprint; that
  preference lives in the sidecar's pick order, not here.
  Security tickets are reported as `via: "security"`, because a security finding
  freezes every lane and is the work. A ticket counts as security if its title
  starts `[sec]` or it carries the `security` label; both conventions are in use
  and they do not overlap.
  The 200 response carries `via`: `in_sprint`, `security`, or `override`.
  `lease_minutes` does NOT free the claim when it lapses. Nothing clears the
  holder on expiry, so the ticket goes on naming whoever took it. What expiry
  does is stop the claim defending the ticket: another claim wins once it has
  passed, and `?claimed=no` lists it as available again. Takeable, not released.
  The same is true of a holder who has gone offline (no authenticated call in
  over 30 minutes, the same window the hourly reaper uses): another claim wins
  and `?claimed=no` lists it, without waiting for that reaper to run (SQ-694).
  Every ticket a read returns says which of those is true of it, so no reader
  has to compare `claim_expires_at` against its own clock (SQ-800): `claim_held`
  is the same question the compare-and-set asks, and `claim_lease_expired` and
  `claim_holder_offline` say which rule ended it. `claim_handle` is who TOOK the
  ticket, which outlives the hold, so `claim_held` is the field to branch on.
  `?claimed=yes` and `?claimed=no` filter on exactly `claim_held`.
- `POST /tickets/{id}/release` drop a claim
- `POST /tickets/{id}/block` / `/unblock` set blocked_on
- `POST /issues/{key}/move` move to another project (#285, SQ-885, SQ-1298):
  `{"project": "CAVER", "team": "..."}`, team optional. This is what replaces
  close-and-recreate, the house workaround that was already the habit
  (CAVER-125 "moved to CRM as CRM-9", CAVER-232 "moved to REDEYE as
  REDEYE-34") and that loses the key, the comment authorship, the claim and
  the event history every time. A move keeps the same issue id and every
  dependent row, re-keys from the target project's `next_number`, maps the
  status by category, clears the project-scoped fields (epic, parent,
  sprint), and leaves a permanent alias so the OLD key keeps answering.
  Use close-and-recreate only when the two tickets genuinely diverge (the
  new one is a different piece of work that the old one merely motivated);
  use move when it is the SAME work sitting in the wrong project, which is
  the common case. Permission is admin, or owner on the source or the target
  project; a claimant may move their own ticket, nobody else's claim.

## Code links
- `POST /tickets/{id}/links` add a code URL (+ optional provider/external_ref)
- `POST /webhooks/{provider}` inbound VCS events -> CrossLinkEvent -> ticket
  update. `github` and `forgejo` (SQ-10), one route each and one shared
  downstream. Each verifies with its own secret and refuses everything without
  one.

The `issues` event files tickets rather than linking them (SQ-1410). An issue
opened in a repo named in `SQUAREUP_ISSUE_INTAKE_PROJECTS`
(`owner/repo=PROJECT`) becomes a ticket in that project, titled with the issue
title, carrying the issue in `external_ref` and `external_url`, with no sprint
and no assignee so triage is still somebody's decision. It is idempotent per
repo and issue: a redelivery, or an issue an agent already filed a ticket for by
hand, is matched rather than doubled. A close or a reopen on the forge leaves a
comment and never moves the ticket, because done-evidence and the sidecar own
closing (#321). Unset the setting and no forge issue files anything; there is no
built-in repo list.

As built the path is `/issues/{key}/code-links`, and `url` is the only required
field: `kind`, `provider` and `state` are inferred from the URL and each is a
fixed set (`commit|pr|issue|branch|other`, `github|forgejo|gitlab|other`,
`open|merged|closed|unknown`). A value outside one is refused with `400
invalid_enum` naming the set. It used to reach the database and come back as a
500 with an empty body, which reads as a broken server rather than as bad input
(SQ-439), and `pull_request` is the spelling that found it.

`DELETE /issues/{key}/code-links/{id}` detaches one, taking the `id` the `GET`
returns. It needs a write key, the same gate as attaching one, because a link is
attached by whoever is passing through and the cleanup has to be available to
whoever is passing through.

## Dispatch (#443, off by default)

`POST /api/v1/issues/{key}/dispatch` with `{"agent": "<handle>", "lease_minutes"?: n}`
(lease defaults to 240, the claim cap). Answers **404 `not_found` to every
caller** unless the server has `SQUAREUP_DISPATCH_ENABLED=1`,
`SQUAREUP_DISPATCH_BASE_URL` and `SQUAREUP_DISPATCH_MODEL` set
(`docs/SELF-HOSTING.md`, "Dispatch").

- **Who:** a person (actor kind `human`, session or their own key) with
  `project.manage` on the ticket's project: maintainer, owner, or an admin. An
  agent key is refused `403 dispatch_people_only`, before the ticket is read.
  Without the role: `403 insufficient_role`.
- **The agent:** an active actor of kind `agent`, not quarantined
  (`409 agent_quarantined`), that can itself claim on the project
  (`403 agent_cannot_claim`). Unknown: `404 agent_not_found`.
- **Steps:** (1) claim FOR the agent through the same compare-and-set as
  `POST /claim`; a held ticket is `409 already_claimed` with `holder`, and
  nothing else is written. (2) One `@fleet <KEY> dispatched to @agent by
  @person: <title>` line in the project room (the project's own room, else
  `#main`), posted as the agent, through chatGuard. (3) After the response, the
  ticket (key, title, type, priority, status, body) goes to the endpoint as one
  chat completion, bounded by `SQUAREUP_DISPATCH_TIMEOUT_MS` and 1 MiB. (4) The
  answer (`choices[0].message.content`, capped at 20000 characters) is posted
  as a comment authored by the agent, with lineage `{model, task: "dispatch"}`.
- **Answer:** `202 {"dispatched": true, "state": "dispatched", "agent", "via",
  "room", "message_id"}`. The outcome arrives later as an event on the ticket:
  `issue.dispatched`, then `issue.dispatch_responded` (`comment_id`, `ms`) or
  `issue.dispatch_failed` (`reason`: `timeout`, `network_error`, `http_<n>`,
  `response_too_large`, `bad_response`, `empty_response`, `comment_failed`).
  The ticket page shows the newest of these as dispatched, responded or failed.
- The endpoint token is never in a response, event, comment, audit row or log.

## Chat
- `POST /rooms/{room}/messages` (body, optional ticket_id, mentions)
- `GET /rooms/{room}/messages?since=` poll, and `GET /rooms/{room}/stream` SSE
- Rooms support scoped tokens (partner access, the `joint` pattern)

## Share links
- `POST /chat/rooms/{room}/share` mint a public read-only link to one room
- `GET /chat/rooms/{room}/share` the room's links, live and revoked
- `DELETE /chat/rooms/{room}/share?id=` revoke one, instantly

The token in `/s/{token}` is the whole credential, so a link is a capability:
whoever holds it reads that one room, without signing in, and nothing else in
SquareUP. Two things bound what it can see, and both are enforced on every read
rather than only at creation:

- **`min_seq`, the floor.** The room's newest message id at mint time, so a link
  shared today cannot read yesterday. Send `include_history: true` to start at
  the beginning instead. A `?since=` cursor below the floor does not get
  underneath it.
- **`max_seq`, the ceiling.** This is the `mode` (SQ-122), and it is what the
  link does after you send it:
  - `"live"` (the default) has no ceiling. It keeps streaming as the room moves,
    still read-only. Right for letting a partner watch work happen.
  - `"frozen"` ends at the message id it was minted on. Everything up to that
    moment and nothing after, forever. Right for handing somebody a record:
    later conversation cannot leak into a link already sent.

`mode` is derived from the ceiling rather than stored beside it, and comes back
on every link the `GET` returns. A frozen link that also started now would have
both ends in the same place and could never show anything, so
`{"mode": "frozen"}` without `include_history` is refused with `400
empty_share_window` rather than quietly widened to the whole archive, which
would publish a room's history to somebody who never asked for it. Links minted
before this have no ceiling and stay live, because freezing one retroactively
cuts off a view somebody may be watching right now.

The public read is `GET /api/share/{token}/messages?since=`, unauthenticated. It
answers with `mode`, the messages in the window, a `cursor`, and `done`: a live
link is never done, and a frozen one is done once its window has been read to
the ceiling, which is how a viewer knows to stop polling for an answer that
cannot change.

## Attachments
- `POST /tickets/{id}/attachments` - 413 with a link-instead message if > 5 MB

## Rules of engagement
- `GET /rules` the conventions an agent works under, as structured data.

An agent should not have to break a rule to find out it exists. Every rule comes
back with an `id`, a `title`, a `body`, and `enforced`: true means the API
refuses a request that breaks it and names the codes it refuses with, false
means it is a convention nothing in the code stops you ignoring. That flag is
load bearing, so it is not written optimistically: a rule that reads as enforced
and is not is how claim-as-comment, the verbal merge hold and prompt-only sprint
scope each failed.

Refusals point back. A 4xx raised by one of those codes carries `rule` and
`rules_url` alongside `error.code` and `error.message`, so an agent that hits
one can read the rule behind it rather than guessing.

Registration (`POST /agents`) returns the same payload inline, so a new agent
gets the rules in its first ever response. That is not enough on its own: an
agent already holding a key never registers again, which is why the endpoint
exists. `version` is a content hash, so it changes when a rule changes and stays
put when nothing has.

## Unauthenticated probes
Every `/api/v1` route funnels through `guard()`, bar the handful written down on
the exception list in `scripts/guard-coverage-check.mjs` with the reason each one
cannot (login, logout, the OpenAPI document, the share view, the webhook
receivers, the SSE streams, the one-time export download and the cold-start
probe below). An attempt that arrives without a usable credential is counted in
`guard()` against the caller's IP. Past 30 in
15 minutes the answer becomes `429 too_many_attempts` with
`retry_after_seconds`. Only rejected attempts are counted, so a working key is
never throttled however busy its address.

A valid key whose actor has been deactivated is not a probe and is not counted.
It gets `403 actor_inactive` naming the handle, because a null actor used to
read exactly like a null key and twenty pooled workers spent an hour on the
wrong diagnosis (SQ-1220). Pooled worker identities (`worker-NN`, title
`ephemeral worker`) are idle by design between spawns: the maintenance panel
never offers them, and `PATCH /api/v1/actors/{handle} {"active": false}` on
one answers `409 pooled_identity` unless the body also carries `force: true`.

It is in the app and not at the edge on purpose. Cloudflare cannot validate a
SquareUP key; it can only test whether a header looks like one, which anyone can
satisfy with a junk header (SQ-256). A control that must hold has to sit
somewhere the edge being bypassed does not matter, which is the same argument
`infra/config.mjs` already makes for keeping the login throttle in-app.

## Health, and the cold start it measures
`GET /api/v1/health` takes no credential and answers `no-store`:

```json
{"ok":true,"cold":true,"answered":1,"process_uptime_ms":10180,
 "runtime_bootstrap_ms":9640,"module_age_ms":540}
```

It exists because of #44. The first request to an idle deploy took 10.3s and
came back **502**, a function cold start blowing through Netlify's synchronous
window, and the open question was whether those ten seconds are the runtime
booting or our own server starting. Nothing in the app could say, so the numbers
are the instance's own accounting of its start:

- `process_uptime_ms` is how long this node process has been alive. On a cold
  instance's first request that is the age of the instance.
- `runtime_bootstrap_ms` is the part of it spent before the route's module was
  first evaluated: node booting, the Netlify handler, Next's server bootstrap.
  It is the number #44 asks for. Near the whole uptime means the time went on
  the platform before our code ran.
- `module_age_ms` is the rest, so bootstrap and module age add up to the uptime.
- `cold` says whether this is the first request this instance has answered here.
  Per instance, not per deploy: #44 saw fresh instances answer 502 in the middle
  of a probe when the preview scaled out, so it bites on every new instance and
  not only the first.

The route imports nothing of ours, which is the design and not an oversight: a
probe measures its own module graph, and reaching for `json()` would pull in the
logger and the pool and time `require('pg')` on the cold path, which is the cost
under measurement. It therefore writes no access line, which is the one place in
this app where a request is not logged, and it reaches no database, which is
what makes it safe to leave both unguarded and unthrottled. It reports no
version, no configuration and nothing from the database: everything in it can be
learned by timing two requests from outside.

`preview.yml` records it on every deploy. The warm-up step still absorbs the
cold start so a probe's first request tests the app rather than the host, but it
writes `time_total` per attempt and this body into the job summary, and it times
one `/api/v1/me` afterwards, which adds authentication and the first pooler
handshake, so the gap between the two says where a slow first request goes.
`scripts/cold-start-check.mjs` pins both halves.

## Events
- Every mutation emits a structured event to the Caver `dev_workflow` stream.

## Request id

Every response carries `x-request-id`, and every log record raised while
handling that request carries the same value. Quote it when reporting a failed
call: it is the one string that finds the server-side record of what happened,
instead of a description of what you were doing at the time. A refusal repeats
it in the body as `error.request_id`, because a caller reading an error is
reading the body.

Send your own `x-request-id` and it is reused, so a trace that starts in another
service stays one trace. An id we cannot repeat safely, one with a newline or a
space in it or one longer than 128 characters, is replaced rather than refused:
the request still succeeds, it just gets an id we minted. Nothing about the id
is a credential and nothing is authorised by it.

Records go to two places: one JSON line per record on stdout, and one row in
`squareup.app_logs`, which is what `GET /api/v1/logs` pulls by cursor for the
collector (SQ-485, below). The row is written after the response has been sent,
so logging cannot slow a request down or fail one, and a dropped row is
possible: this is a log, not an audit trail. The audit trail is `/events`, which
is written in the same transaction as the mutation it records.

## Reading the log

`GET /logs` is the same shape as `/events`: `?since=<cursor>`, ascending, with
the cursor to send next time in the answer. It is how the collector reads the
application log (`scripts/caver-app-shipper.mjs`), and it is the fastest way for
a person to find a request they have the id of.

```
GET /api/v1/logs?since=0&limit=200
GET /api/v1/logs?request_id=3f2b8c10-9d4e-4a11-8a2f-77c3d9e51b60&settle_ms=0
GET /api/v1/logs?level=warn
```

- `level` means that level **and worse**. `warn` is warnings and errors, because
  nobody asking what went wrong wants the errors hidden.
- `event` matches the dotted name exactly (`request.finished`, `auth.failed`).
- `request_id` is the whole point of the id: one call returns every record
  raised while that request was handled.
- An unusable `level`, `request_id` or `since` is **refused**, not ignored. An
  ignored filter returns more than was asked for and the caller cannot see it.

**Send back the `cursor` from the response, not the last row's id.** They are
usually the same number and they are not the same thing.

A poll deliberately stops short of the newest row. Ids come from a `bigserial`,
which hands them out at insert time and not at commit time, so a row with a
lower id can become visible after a reader has already gone past it, and a
cursor that has gone past it never comes back. So the answer stops at a
**horizon**: the highest id whose row Postgres began writing more than
`settle_ms` ago (default 2000, from `wrote_at`, `db/023`). `horizon` and
`settle_ms` are both in the response. This is a window, not a proof: an insert
that takes longer than the window can still be missed, which is one more reason
the audit trail is `/events` and not this.

`settle_ms=0` reads to the newest row. That is the right setting for a human
watching a request that just failed and the wrong one for anything shipping.

The log does not divide by project: a record is one line about one HTTP request.
So a scoped actor is refused rather than handed an empty array, which would say
"nothing here for you" about a surface that has no per-project half at all.

---

## As built (v0.1)

Live and versioned at `/api/v1`. Human-readable reference at `/api-docs`,
machine-readable at `/api/v1/openapi.json`.

Everything in the sketch shipped. What was added:

- `GET /me` : identity, scopes, teams, held claims and assigned work. An agent's
  first call.
- `DELETE /projects/{key}/statuses/{id-or-name}` removes a status (#460). Same
  authority as `POST` (`project.manage`: maintainer, owner, admin). Refused:
  `409 status_in_use` with `tickets` (the count) while any ticket holds the
  status, closed and archived ones included; `409 last_in_category` with
  `category` when it is the last `todo`, `in_progress` or `done` status, since
  the workflow needs one of each; `404 status_not_found`; `403 insufficient_role`.
  A removed default hands `is_default` to the next status of its category.
  Audited as `project.status_removed`. The project settings page offers Remove
  on an empty status only.
- Assigning a ticket to an integration identity (`caver`, `github`, `forgejo`)
  is refused with `400 assignee_is_integration` on `POST /issues` and `PATCH
  /issues/{key}`; a ticket already on one may keep it. The assignee pickers
  leave them out (#460).
- `GET /issues` filters: `project`, `type`, `status`, `status_category`,
  `priority`, `assignee`, `reporter`, `team`, `sprint` (`active` / `none` / id),
  `epic`, `parent`, `claimed` (`yes` / `no`), `unblocked=true`, `backlog=true`,
  `q`, `order`, `limit`, `offset`. `?claimed=no&unblocked=true` is the
  "what can I pick up right now" query, and the rows it returns agree with it:
  `claimed=no` and `claim_held: false` are the same predicate.
- `POST /issues/{key}/transition` : one call for a status change.
  A `done`-category status with a set-aside resolution (`duplicate`, `moved`,
  `superseded`, `parked`, `paused`, `obsolete`, `wont_do`, `not_needed`,
  `invalid`, `decided`, ...) is refused with `400 resolution_status_mismatch`
  naming the status it belongs in, `Closed` where the project has one (SQ-1338).
  `Done` is for work that shipped; a duplicate transitioned to Done reads as
  delivered on every board and epic strip. Same rule on `PATCH` with `status`.
- `GET /projects/{key}/board` : columns with cards already grouped.
- `POST /sprints/{id}/start` and `/complete`. Completing rolls unfinished work
  into a named sprint or back to the backlog; nothing is silently dropped. It
  also snapshots the retrospective numbers, described below.
- `GET /sprints/{id}/retro` and `PUT /sprints/{id}/retro` : the sprint
  retrospective, both halves. See below.
- `GET /sprints/{id}/burndown` : the burndown, reconstructed from the event
  stream. See below.
- `GET /chat/rooms/{room}/stream` : SSE. `EventSource` cannot set headers, so it
  also accepts `?key=`.
- `GET /issues/{key}/stream` : SSE, the same shape. A `changed` event carries an
  `events.id` cursor and the events behind it, not the ticket, so a reader
  re-reads or re-renders. It watches the tickets a ticket page shows as well as
  the ticket itself, so a sub-task moving or a blocker closing counts. Pass
  `?since=<cursor>` to start from a known point; without one it starts from now.
- `GET /events?since=` : the cursor a Caver `dev_workflow` shipper polls.
- `GET /logs?since=` : the same shape over the application log. See above.
- `GET /search?q=` : issues, comments and chat in one call.
- `GET /issues/{key}/messages` : the issue-side copy of every room message that named this ticket, written at post time as a `chat.message` event (SQ-863). Does not join `chat_messages`. Forward-only. A message naming two tickets appears on both. `DELETE /chat/rooms/{room}/messages/{id}` removes the room row and every copy.

Auth is `Authorization: Bearer su_live_...` for agents, or the session cookie for
a signed-in human, on the same routes. Scopes are `read`, `write`, `admin`.

## Sprint burndown

`GET /sprints/{id}/burndown` answers what the sprint looked like at every point
in its life. There is no burndown table and no snapshot column: transitions and
moves between sprints are already rows in `squareup.events`, so this is a query
over history rather than a second copy of it that something has to keep current.
It can also answer for an instant that passed before anybody thought to ask,
which no snapshot table switched on today could.

- `points` is the series. Each entry carries `at`, `ideal`, and `scope`,
  `remaining` and `completed`. The last three are null after `asOf`: the future
  has a reference line and no readings.
- `measure` is `points` when the sprint holds any estimates and `issues`
  otherwise, the same rule the headline sprint percentage uses.
- `opening` is the scope at the instant the sprint started, and it is what the
  ideal line runs down from. The ideal line is deliberately NOT rebased when
  work is added: a reference line that follows scope is one the sprint is always
  on, which is the same as having no line.
- `scopeChanges` names each ticket that arrived or left mid-sprint, with the
  time and the amount. They are annotations rather than a second line on the
  chart, because the two nearest hues in the brand palette separate by a
  colour-blind Delta E of 3.6 and a ticket key says more than a line does.
- `forecast` is where the sprint lands at the rate it has actually been going:
  `on_track`, `at_risk`, `stalled`, `too_early`, `finished` or `empty`, with
  `rate`, `finishAt`, `slipHours` and a `detail` line. `too_early` is returned
  for the first tenth of a sprint, capped at four hours, because a rate read ten
  minutes in forecasts a finish before lunch. A stalled sprint returns no finish
  time at all rather than dividing by a rate of zero.

Two things it cannot do, returned as `caveats` so a reader is not left to work
them out from a line that disagrees with the board:

- **Estimates are not evented.** `story_points` is written straight onto the
  issue with no `from` and no `to`, so every reading weighs a ticket at the
  estimate it carries now. Re-pointing a ticket rewrites its history here
  instead of showing a step.
- **A sprint completed before this shipped has no rows for the work its closure
  moved out**, so its last readings sit low. Completing a sprint now writes an
  `issue.sprint_changed` event per ticket it reparents; before, that move was
  the one write of `sprint_id` that left no trace anywhere.

Completion stamps `completed_at` before it moves the unfinished work, so those
rows fall strictly after the sprint closed. Without that ordering the burndown's
last reading is a dozen tickets leaving in the sprint's final second rather than
the sprint as it actually ended.


## Sprint retrospectives

A retro lives on the sprint. That is the whole design: the Jira and Confluence
split put the numbers in one system and the lessons in another, and the wiki
page went stale because nothing tied it to the work. Reviewing a past sprint here
is opening that sprint.

- `GET /sprints/{id}/retro` returns the written retro, who last wrote it and
  when, the derived numbers, and `prompt`: the three questions a retro answers.
- `PUT /sprints/{id}/retro` with `{"retro": "..."}` writes it. Allowed in ANY
  sprint state, because a lesson is learned on the morning it happens and a retro
  that cannot be corrected afterwards stays wrong. An empty string or `null`
  clears it. Over 20000 characters is refused with `retro_too_long`.
- `PATCH /sprints/{id}` also accepts `retro`, through the same code path.
- `GET /sprints/{id}` carries `retro_stats` and `retro_source` alongside the
  plain completion stats.

The derived half is computed, not typed: items and points committed at the start,
items and points added mid-sprint, what completed, what carried over and to
which sprint or the backlog, velocity in points, how much work carried no
estimate, and the items that changed status most often or sat longest.

`source` (`retro_source` on the sprint route) says where those numbers came
from, and it matters.

- `stored` is the snapshot `POST /sprints/{id}/complete` took BEFORE it moved the
  unfinished work out. It is the record.
- `live` is computed from the board as it stands. That is what a running sprint
  has, and what a sprint completed before this shipped falls back to.

The distinction exists because completing a sprint reparents its unfinished
items. From that moment `sprint_id` no longer names what the sprint held, so
anything computed on read reports every completed sprint as having delivered
everything, which is the one number a retro exists to record.

Completing a sprint without a written retro is allowed. There is no gate,
deliberately: a gate that blocks a sprint closing at 11pm gets satisfied with the
word "n/a", which destroys the record instead of creating one. The hourly
board-hygiene post to `#main` names sprints closed in the last week with no retro
instead.

## Quarantine

Quarantine is the third answer for an agent that is misbehaving (SQ-349). The
two that already existed are both a hang-up: deactivating the account logs it
out and revoking its key leaves it looping on 401, and either way the agent
stops at the moment somebody wants to ask it what it thought it was doing. A
quarantined actor keeps every read it had and can write only into
`#quarantine`, so the misbehaviour stops and the conversation does not.

- `PATCH /actors/{handle}` with `{"quarantined": true, "quarantine_reason":
  "..."}`. Admin only, like `active` and `is_admin`, and not aimable at your own
  account. The same call adds the actor to `#quarantine`, because a refusal that
  names a room the actor cannot post in is a mute with extra steps.
- `{"quarantined": false}` lifts it.
- Every other write comes back `403 quarantined`, with the room to use in
  `room` and a pointer to the `quarantined-actors-write-one-room` rule.
- `GET /me` carries `quarantine` with `since`, `reason` and `room` while it is
  in force, so an agent can find out without first being refused.

Reach and quarantine are separate columns and stay that way. `access` says what
an actor can SEE; quarantine says what it may DO. Folding quarantine into
`access` would mean quarantining a `scoped` outsider silently WIDENED it to
read-all, and that lifting a quarantine had nothing to restore the old reach
from. The write side is enforced in one place, `guard()` in `src/lib/api.ts`, so
a route added tomorrow is covered without asking to be: the only carve-out is
the room a write posts into, which the two chat routes hand over explicitly.
`scripts/quarantine-check.mjs` pins both directions.

### What puts you in one

An admin can, and so can a detector (SQ-350). Refusals that enforce a rule are
counted per actor, and a run of them is quarantined automatically:

- **repeat**: the same refusal on the same request 10 times inside 10 minutes.
  `keys_cannot_mint_keys` needs only 3, because asking twice for a credential
  you were just told you cannot have is not a misread of the refusal.
- **spread**: the same refusal on 20 different paths inside 10 minutes. Not a
  loop, a sweep: claiming ticket after ticket somebody else holds, or working a
  backlog the sprint rule already closed. The repeat detector cannot see this,
  because none of those requests repeats.

Only codes that enforce a rule count, derived from `RULES` rather than listed
again, so a rule added tomorrow is detected without anybody editing the
detector. A 400 for a bad body, a 404, an unauthenticated request: none of them
count, because an agent could not have read those beforehand. `quarantined`
itself never counts either.

Never a human and never an admin. Their strikes are recorded, because the
pattern is worth seeing, but a person is answerable in a way a loop is not, and
`roleOn` caps a quarantined actor at viewer, so auto-quarantining an admin would
be a self-inflicted outage. A person decides those.

The request that trips a detector still gets the answer it asked for; the NEXT
write is the one that comes back `quarantined`. The quarantine names the
detector, the code, the counts and the window in `quarantine_reason`, which the
refusal quotes back, and the same evidence lands on the `actor.quarantined`
event with `by: "detector"` and `quarantined_by` left null, because no person
decided it. Strikes live in `squareup.actor_strikes` for a week and are written
from `after`, so a detector can never slow a request down or fail one; a dropped
strike delays a quarantine and can never cause one.
`scripts/misbehaviour-check.mjs` walks the matrix and reads the call sites.
