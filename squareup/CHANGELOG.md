# Changelog

Keep-a-Changelog + SemVer, per RES house rule.

## [Unreleased]

## [0.106.3] - 2026-12-03

### Security
- Cleared the dev-only dependency alerts (#468, #447). The pinned deploy CLI in tools/netlify-cli moves from 27.16.0 to 27.23.0, with npm overrides forcing patched tar (8.1.1), cross-spawn, ws, http-proxy-middleware, minimatch and glob; `npm audit` there reports 0. The root overrides now also pin minimatch, glob and cross-spawn to patched releases (eslint 8 and eslint-config-next 14 stay); root `npm audit` reports 0. The app runtime was already clean. `netlify deploy --prod --build` still works in 27.23.0 (`--build` is the default and only warns), so scripts/deploy-local.sh is unchanged.

## [0.106.2] - 2026-12-03

### Security
- A failed audit write now leaves a trace in the chain itself (#466). `seq` is the last existing
  row's plus one, so a row that was never inserted left no gap, and `audit-verify` reported an
  intact chain over it; the docs claimed the opposite, and since 0.106.1 the normaliser refuses
  some details on purpose. Now an `audit.write_failed` row is appended in its place (tried twice):
  the failed action name, a fixed error code, `outcome` (`proceeded` or `refused`) and a sha256 of
  the detail, every value built by the writer, never the raw detail, an error message or an object
  id that is not a plain token, so the failure path cannot carry injected content. If that row
  fails too, `audit.write_lost` is logged. `audit-verify` prints WRITE FAILURES (verified rows
  only; a forged one is a break) and WRITE LOST (`app_logs`, 14 days), and
  `GET /api/v1/admin/audit/heads` returns `write_failed` and `write_lost_14d`.
- Consequential actions fail closed: the act and its audit row commit in one transaction, or the
  act is refused with 503 `audit_unavailable`. `apikey.mint`, `card.issue`, quarantine lift (new
  `actor.quarantine_lift` row), `retention.hold.release`, `retention.policy.update`,
  `export.requested`, `export.downloaded` (no bytes without the row), and `dispatch.request`
  (written before the ticket is sent out). Revocations, placing a quarantine or hold, and every
  other action stay fail-open with the trace above. Placing a quarantine is now on the chain too
  (`actor.quarantine`). `docs/AUDIT.md` says exactly what is and is not detectable.
- `HttpError` moved to `src/lib/http-error.ts` (re-exported from `model.ts`, no call site change)
  so the audit writer, which scripts load directly, can throw one.

## [0.106.1] - 2026-12-03

### Security
- The audit chain now hashes exactly what it stores (#464). A JS Date in an audit row's `detail`
  was hashed as `{}` while the row stored its ISO string, so every `card.issue` row
  (`PUT /api/v1/actors/{handle}/card`, `expires_at`, since 0.82.0) made `audit-verify` report the
  chain BROKEN, hiding any real tamper behind a known false alarm, and the hash never covered the
  card expiry. `recordAudit` now normalises `detail` once (a Date becomes its ISO string, an
  undefined property is omitted) and hashes and inserts that same object; anything with no single
  JSON form (bigint, Map, Set, Buffer, class instances and so on) throws and is logged as
  `audit.write_failed`. New rows carry a version tag inside the hash (`v: 2`).
- `scripts/audit-verify.mjs` reports rows the old writer made as `legacy unhashed field (fixed in
  0.106.1+, #464)` with the field names, counted apart from verified rows, instead of a break. That
  path closes at the first row the fixed writer made, and any other mismatch, including any other
  field of a legacy row, is still a break. The `expires_at` of a `card.issue` row written before
  0.106.1 was not tamper-protected and still is not: see docs/AUDIT.md.

## [0.106.0] - 2026-12-03

### Fixed
- A person who creates a project (the new-project form or `POST /api/v1/projects`) is now its owner,
  written in the same transaction and audited as `project.member_added` like any other membership
  change. They were only a contributor on their own project and could not run sprints or edit its
  workflow (#459). An agent key that creates a project is not made an owner. Existing projects are
  unchanged.
- The sprint create, start, complete, delete, edit and retro actions, the status remove and project
  settings actions, and the grant and revoke role actions no longer return silently when the role
  is too low. The page shows the same text the REST API gives in its 403 `insufficient_role`.

## [0.105.0] - 2026-12-03

### Added
- `DELETE /api/v1/projects/{key}/statuses/{id-or-name}` removes a project status, and the project
  settings page has a Remove control on each empty status. Needs `project.manage` (maintainer,
  owner, admin). Refused with 409 `status_in_use` and the ticket count while any ticket, closed or
  archived included, is in it, and with 409 `last_in_category` for the last todo, in progress or
  done status. Audited as `project.status_removed` (#460).

### Fixed
- The ticket Fields assignee dropdown, the new ticket form and the new ticket dialog no longer
  offer integration identities such as Caver; assigning a ticket to one through the API is
  refused with 400 `assignee_is_integration` (#460).

## [0.104.3] - 2026-12-03

### Fixed
- User-facing text no longer tells installs to use Doppler (retired): the register-agent result,
  the /rules key rule and the API docs webhook note now name a generic secrets store or the server
  environment (#456).

## [0.104.2] - 2026-12-03

### Fixed
- **Team page no longer lists integration actors as rows (#454).** `caver`, `github` and `forgejo`
  were grouped under "No registrar". They are left out of every per-actor group and shown as one
  collapsed "Integrations" line at the bottom; `GET /api/v1/team` gains an `integrations` summary. The Dashboard "Agents" panel leaves them out too.

## [0.104.1] - 2026-12-03

### Fixed
- **Dispatch no longer offers integration identities (#452).** The ticket page agent picker leaves
  out `caver`, `github` and `forgejo`, and `POST /api/v1/issues/{key}/dispatch` refuses them with
  400 `agent_is_integration`. The ticket comment placeholder and the export issues placeholder use
  the generic `PROJ-12` style key instead of `SQ-3`.

## [0.104.0] - 2026-12-03

### Changed
- **A fresh install no longer shows RedEye-internal text (#450).** Placeholders and examples are
  generic: `PROJ-12` for ticket keys (sidebar search, command palette, chat, API docs), a neutral
  Perspective notes example, prefix `ops` giving `ops-otter_47` and role `build worker` on the
  register-an-agent forms. The API keys curl examples use the instance's own public URL instead of a
  hard-coded host, and the comment SquareUP leaves on a closed GitHub issue links to it too.
- **People and agents lists integration identities apart (#450).** `caver`, `github` and `forgejo`
  sit in an Integrations section, not counted as agents. The Team page leaves them out of the
  "Agents active" figure and each fleet's agent count. No rows or migrations changed.
- **New projects no longer get `Waiting: Security` and `Evidence Retention` (#450).** They belong to
  the RedEye security and Caver evidence workflows. Existing projects keep them; the webhook and the
  evidence deposit already leave a ticket in place when a project has no such status, and a project
  that wants one adds it from its statuses settings.

### Fixed
- **Team Closed credits merge-webhook closes (#450).** The close event had no actor, so the Closed
  column read 0 whatever the webhook did. It now names the actor the PR is from: the `[handle]` or
  Co-authored-by attribution, else the forge login when it is an actor's handle. A merge that names
  nobody stays uncredited and the Team page says how many such closes there were. Moves to Done by
  any actor through the API were already counted.

## [0.103.1] - 2026-12-02

### Security
- Bump next to ^16.4.6 (lockfile 16.5.0) for seven advisories in 16.0.0 to 16.4.4 (response injection
  and disclosure when self-hosted, HttpOnly cookie exposure on Edge routes, cache
  disclosure and poisoning, SVG bypass in image optimization) (#445).

## [0.103.0] - 2026-12-02

### Added
- **Dispatch: hand a ticket to an agent from the ticket page (#443).** Off by
  default. With `SQUAREUP_DISPATCH_ENABLED=1`, `SQUAREUP_DISPATCH_BASE_URL` and
  `SQUAREUP_DISPATCH_MODEL` set, a person with maintainer or owner on the
  project (or an admin) sees a Dispatch panel, picks a registered agent actor,
  and `POST /api/v1/issues/{key}/dispatch`: claims the ticket for that agent
  through the existing compare-and-set (409 names the holder), posts one
  `@fleet` line in the project room as the agent (chatGuard applies), and,
  after the response, sends the ticket as a chat completion to the one
  configured OpenAI-compatible endpoint, with a timeout
  (`SQUAREUP_DISPATCH_TIMEOUT_MS`, default 120000) and a 1 MiB response cap.
  The answer is posted as a comment authored by the agent, with server-side
  lineage. Each step is an audit row (`dispatch.claim`, `dispatch.announce`,
  `dispatch.request`, `dispatch.response` or `dispatch.failed`) and the ticket
  shows dispatched, responded or failed from the `issue.dispatched`,
  `issue.dispatch_responded` and `issue.dispatch_failed` events.
- Off, the route answers 404 to everyone and the panel is not rendered. Agent
  keys are refused (`dispatch_people_only`). `SQUAREUP_DISPATCH_TOKEN` goes on
  the outbound header only: never to the browser, a log, an event or an audit
  row; a failure is stored as a fixed reason code, never upstream text.
- `scripts/dispatch-check.mjs`: switch, refusals, claim conflict, happy path
  against a real local endpoint, timeout, oversize and bad responses, and the
  token leak checks.

### Changed
- The room insert (`src/lib/chat-post.ts`) and the comment insert
  (`addComment` in `model.ts`) are shared helpers now, used by their routes and
  by dispatch, so a dispatched line or answer is the same row a typed one is.

## [0.102.0] - 2026-11-24

### Changed
- **The backup works with no AWS (#432).** The AWS account is locked out; the S3
  upload had failed with `InvalidAccessKeyId` since 2026-11-23 and the freshness
  check had posted `UNKNOWN` hourly since. Artefacts now go to a local directory
  by default (`/volume1/docker/squareup-backup/local`: `hourly/`, `daily/`,
  `monthly/`), same client-side AES-256-GCM, written atomically (temp file,
  fsync, rename, 0600). S3 stays behind `SQUAREUP_BACKUP_BACKEND=s3`. Backup,
  tier decisions, the freshness check, `restore.mjs` (new `latest`) and the
  restore drill all read through one store interface
  (`scripts/lib/backup-store.mjs`).
- The freshness window follows the job's cadence: 27 hours for the daily NAS job
  (was 3, an hourly assumption).
- The NAS job no longer receives AWS credentials.

### Added
- Local retention, a pure decision function (`scripts/lib/backup-retention.mjs`):
  hourly 2 days, daily 35, monthly 400, only after a verified run, never the
  newest of a tier, data and roles removed together.
- `SQUAREUP_BACKUP_COPY_DIR`, an optional second directory every artefact is also
  written to.
- `scripts/backup-store-check.mjs`, `scripts/backup-retention-check.mjs`, and
  local-root cases in `scripts/backup-freshness-check.mjs`.

## [0.101.0] - 2026-11-21

### Added
- **The daily backup keeps its own copy on the NAS (#430).** `backup.mjs
  --local-dir <dir>` writes the same encrypted data and roles artefacts it
  uploads, at the same tier paths, plus a `.sha256` beside each. The DS1520 job
  passes `/volume1/docker/squareup-backup/local` (root only) and prunes it on
  the bucket's lifecycle: hourly 2 days, daily 35, monthly 400. Same envelope
  and key as S3, so `restore --file` reads either copy.

## [0.100.1] - 2026-11-12

### Fixed
- **The Postgres shipper stops on a rate limit instead of failing (#352).** Its
  first scheduled run caught up from a cold cursor and hit Supabase's 429
  ThrottlerException after 11 pages, exiting 1 with the cursor safely saved.
  A 429 now ends the run with a note and the next run resumes, and a run takes
  at most 5 pages, so a backlog drains over a few runs and steady state stays
  one page per 5 minutes. The stall check is unchanged.

## [0.100.0] - 2026-11-12

### Added
- **The Postgres log shipper runs (#352, SQ-1590).** `scripts/caver-postgres-shipper.mjs`
  sat unscheduled because the Management API token was not in the squareup
  secrets. Matt chose to borrow the account-wide `SUPABASE_ACCESS_TOKEN` from
  OpenBao `ai-context` at run time rather than copy it, so the new
  `ai.etairos.squareup-caver-postgres-shipper` job wraps the run in
  `secrets run ai-context --include SUPABASE_ACCESS_TOKEN`, renames it in an
  inner shell, and never puts it in argv or a file. Every 5 minutes, like its
  siblings. `infra/caver-config.mjs` marks it scheduled.

### Fixed
- **The shipper reads Supabase's current logs endpoint.** `logs.all` answers
  410. The new `analytics/endpoints/logs` is one ClickHouse `logs` table
  filtered by `source = 'postgres_logs'`, needs `iso_timestamp_start` and
  `iso_timestamp_end`, keeps the Postgres fields as `parsed.*` keys in a
  `log_attributes` map, and returns timestamps as ISO strings. `fetchLogs()`
  and `logsQuery()` are rewritten for it; rows are normalised to the shape
  `postgresRecord()` already reads, and the cursor keeps microsecond precision.
  First real run: 500 rows into `squareup_ops` as `squareup:postgres`, none in
  `index=unknown`.
- **The committed shipper plists no longer call Doppler.** `tools/launchd/`
  still ran `doppler run`, while the installed jobs had been switched to
  `secrets run` by hand, so `scripts/install-shipper.sh` would have reinstalled
  both working shippers broken. The committed plists now match the installed
  ones, and the scripts' usage lines say `secrets run redeye_squareup`.

## [0.99.0] - 2026-11-12

### Changed
- **The backup and the restore drill run daily on the DS1520 NAS, not on the Mac
  (#401, #194).** Matt, 2026-11-12: daily backups on the NAS, not this Mac. The
  Mac jobs (hourly `backup-mac.sh`, weekly `restore-drill-mac.sh`) started a
  Homebrew Postgres on Matts-Air for every verify. `scripts/nas-backup-run.sh`
  runs both once a day from a DSM task (03:27, emails Matt on failure):
  `backup.mjs` then `restore-drill.mjs`, each against a throwaway `postgres:17`
  container whose network namespace the tools container shares, so the verify
  target is still loopback (SQ-1608) and nothing is published. The drill keeps
  its app-role read/write check and the build-and-serve check. Same bucket, same
  keys, same artefact names; at one run a day, `hourly/` gains one object a day
  and `daily/` and `monthly/` fill as before.
- `scripts/nas-backup-deploy.sh` installs it from a Mac: a `git archive`
  snapshot plus `npm ci`, a root-only mode-600 env file written from OpenBao
  with the share ACL stripped, the `squareup-backup-tools:1` image from
  `infra/nas-backup/Dockerfile`, and the DSM task. The job runs the snapshot it
  was given, so re-run the deploy after changing the backup or drill scripts.

## [0.98.0] - 2026-11-11

### Added
- **/actions lists every open ticket that needs a human (#341).** Below the
  Approvals queue, a "Needs a human" panel lists every open ticket on the
  humans team (the set behind Perspective's "Needs a human" rows, which caps
  them), highest priority first, scoped to the projects the viewer can read.
  Clearing one is handing it off (team off humans) or closing it. At listIssues'
  500 ceiling the count reads `500+` and the page says how to see the rest.

## [0.97.0] - 2026-11-11

### Added
- **Issue activity filters by kind and takes a limit (#368, SQ-1427 remainder).**
  `GET /issues/{key}/activity?kind=issue.sprint_changed` returns only that
  kind, filtered BEFORE the newest-N window is taken, so one field's history is
  one call on any ticket. On CAVER-140 the September sprint changes had fallen
  outside the newest 250. `kind` may repeat or be comma-separated; `?limit=`
  goes up to 1000 (default 250, unchanged). A malformed kind is a 400 rather
  than an empty list that reads as "this never happened". Parsing is in
  `src/lib/activity-query.ts`, with cases in `scripts/activity-query-check.mjs`.

## [0.96.3] - 2026-11-11

### Fixed
- **A ticket key in a branch name counts only at the start of a path segment
  (#374).** `pin/iceberg-go-redeye-30` read as REDEYE-30, because `\b` is
  satisfied by the `-` before `redeye`, and four caver-go pin PRs were linked to
  an unrelated RedEye ticket. A branch key now has to start the name or follow
  `/` or `_`. Its end is "no letter or digit follows" rather than `\b`, so
  `caver-2869_fix` yields CAVER-2869, which it never did. Title and body
  matching are unchanged. Cases in `scripts/vcskeys-check.mjs`.

## [0.96.2] - 2026-11-11

### Fixed
- **A PR merged into a non-default branch no longer moves its ticket to done
  (#373).** A stacked PR merges into its parent's branch, so the change has not
  landed: CAVER-2857 went Done on caver-go#9683 while the carry to main
  (#9686) was still open. The adapters now read `pull_request.base.ref` and
  `repository.default_branch`, and `autoAdvance` records
  `vcs.merged_off_default` and leaves the status alone when they differ. When
  either is missing from the payload the old behaviour stands. Cases in
  `scripts/webhook-adapter-check.mjs`.

## [0.96.1] - 2026-11-11

### Fixed
- **The sprint report mail runs on the Mac's Python 3.9 (SQ-1812, SQ-1813).**
  `scripts/sprint-report-mail.py` failed at import with `TypeError: unsupported
  operand type(s) for |` because the pm_sidecar runs it with `/usr/bin/python3`,
  which is 3.9, and `str | None` annotations need 3.10. `from __future__ import
  annotations` defers them. Checked: it compiles under 3.9, and `--dry-run`
  renders SQ S16, S17 and S18 against production.

## [0.96.0] - 2026-11-09

### Added
- **A sprint does not complete without a retro, and a closed sprint has a
  management report (SQ-1812, part of #414).** Every completion path (POST
  /sprints/{id}/complete, the sprint page button, PATCH `state: completed`)
  asks `retroGate` in src/lib/sprint-retro.ts and refuses 409 `retro_required`
  with `gaps` until the retro is 400+ characters and says what shipped, what
  went wrong or slipped, and what changes next sprint; placeholders and the
  unfilled template do not count. Agents have no override; a human org admin
  may override with a reason, recorded as `sprint.retro_gate_overridden`. New
  rule `a-sprint-closes-with-a-retro`. This reverses the no-gate note in
  db/022. GET /sprints/{id}/report.html renders the report (verdict, KPI tiles,
  burndown, velocity over six sprints, work by project and type, cycle time,
  shipped, slipped with reasons, security, risks, the retro) as table-based,
  inline-styled HTML that renders in Gmail and iOS Mail, linked from the sprint
  page. scripts/sprint-report-mail.py mails it to Matt once per sprint, guarded
  by the new `report_sent_at` stamp (db/042, POST and DELETE
  /sprints/{id}/report-sent). The sidecar retro writer that calls it is SQ-1813
  (ai-context#674); GOALS.md highlighting is SQ-1814 (#415).

## [0.95.1] - 2026-11-09

### Fixed
- **The local deploy's probes can sign in (SQ-1815, part of #417).** The first real run of
  `deploy-local.sh` deployed 0f72952 cleanly, then reported lost-update, attachment and
  code-links probes as failed with "could not sign in": they log in as matt, and
  `SQUAREUP_MATT_PASSWORD` is in OpenBao `private_internal`, not `redeye_squareup`. The
  probe step now runs inside `secrets run private_internal --include SQUAREUP_MATT_PASSWORD`
  as well. The same three probes pass against production with it.

## [0.95.0] - 2026-11-09

### Security
- **The deploy tool is pinned, not fetched as `@latest` (SQ-1815 review).**
  `deploy-local.sh` ran `npx --yes netlify-cli@latest` with every production
  secret in its environment, unattended. It now installs netlify-cli 27.16.0 from
  its own lockfile (`tools/netlify-cli`, integrity hashes, `--ignore-scripts`)
  and runs that binary.
- **Merged fixes reach production again without Actions (SQ-1815, part of
  #417).** With deploy.yml disabled, production sat on 95efc64 while #409 and
  five more merges waited. `scripts/deploy-local.sh` runs deploy.yml's steps in
  order (npm ci, typecheck, infra drift check, migrate, build + netlify deploy
  --prod, every probe), only from a clean tree at origin/main, and stops on
  infra drift instead of applying it. `scripts/deploy-watch.sh`, every 10
  minutes from launchd (`install-mac-jobs.sh deploy`, explicit only), deploys
  origin/main from its own clone when production is a strict ancestor of it,
  never over a diverged production, and emails Matt on a failed deploy, an
  unreadable or diverged production, or a lag over 60 minutes. Both take
  `--dry-run`; `migrate.mjs --status` reports pending migrations and applies
  none. Three probes need `SQUAREUP_MATT_PASSWORD`, which OpenBao does not hold
  yet (SQ-1816, #419).

## [0.94.2] - 2026-11-04

### Security
- **The overrides no longer hold glob and minimatch in advisory ranges (SQ-1806,
  fixes #412).** The #314 overrides pinned glob ^10.5.0 and minimatch ^9.0.7,
  which kept Dependabot #6 (GHSA-3g3m-2fjr-6pw4, glob <=14.0.1) and #7
  (GHSA-g3hv-75wg-m249, minimatch <11.0.1) open. Now glob ^14.0.2 and minimatch
  ^11.0.1; npm audit reports 0. Dev scope only (eslint tooling), never in the
  deployed app. Typecheck and next build pass.

## [0.94.1] - 2026-11-04

### Fixed
- **The Mac jobs run again after Doppler was revoked (SQ-1805, fixes #410).**
  backup, board-hygiene with the claim reaper, pool-watch and restore-drill all
  called `doppler run`, so every run since 2026-11-03 failed and no backup was
  taken after 2026-11-02 22:31Z. They now read secrets from OpenBao with
  `secrets run redeye_squareup` (and `ai-context` for the git token and the
  alert mail), with ~/.local/bin on the jobs' PATH. The failure alert is still
  email to Matt; mac-alert-email.py also accepts the password as SMTP_PASSWORD,
  the name OpenBao holds it under. install-backup-mac.sh installs all four jobs
  and rewrites the plists to the installing user's home, so they run on IC-mac.

## [0.94.0] - 2026-11-03

### Security
- **close_case has no door beside it, and an approved one executes (SQ-1518,
  SQ-1555, fixes #408).** The approval primitive (SQ-1001) shipped unwired, and
  an agent could close a Caver case by moving its status, which is close_case
  with no human in it. The SQ-1518 fix (PR #347) went stale unmerged; this
  replays it onto main and closes the two doors it left. A non-human moving a
  case (a Caver-linked issue) into a done-category status is refused
  `close_case_needs_approval`, a code on the consequential-actions rule, so it
  carries the rules pointer and counts as a strike. The check is pure
  (`closeCaseRefusal` in consequential-action.ts) and enforced in four places:
  `updateIssue` (PATCH, transition, the board); an agent's `/close` comment,
  before the comment is written and before Caver is called; the webhook merge
  auto-advance, where a merged PR saying `fixes <case key>` now records
  `vcs.merged_case_needs_approval` and leaves the case open; and the
  cross-project move, which is refused 403 and rolls back when the target's
  fallback status would close a case. Approving a close_case request closes the
  case through `updateIssue` as the requester, carrying the approved action id,
  so the GitHub and Caver syncs fire as for any close; a failed execution is
  recorded as `action.execute_failed` and the approval stands. Caver mirroring a
  close it already made passes. Humans are unaffected. An agent that closes on
  evidence, the sidecar included, now requests close_case for a case.
  `scripts/consequential-action-check.mjs` pins all four call sites.

## [0.93.1] - 2026-10-30

### Changed
- **The login page no longer shows where SSO is (fixes #403).** The "Sign in with
  SSO" button appears only when the URL carries `?sso=1`, or when
  `SQUAREUP_LOCAL_LOGIN_DISABLED` is on so nobody is locked out. Without the
  param the page is the password-only page and nothing in it or its data names
  the provider; with OIDC unconfigured `?sso=1` does nothing. The OIDC routes are
  unchanged. `scripts/oidc-check.mjs` pins the rule and that the page uses it.

## [0.93.0] - 2026-10-30

### Added
- **SSO through an OIDC provider (fixes #394).** Authorization code flow with
  PKCE S256 for a confidential client: state and nonce bound to the browser in a
  sealed `__Host-` cookie, ID token verified against the provider's JWKS plus iss,
  aud, azp, exp and nonce, and `acr` must be exactly `mfa`. Only members of a
  configured group get in, mapped to an EXISTING human actor by a configured
  mapping or a verified email; nobody is auto-created. It ends in the same
  `su_session` cookie as a password, for 12 hours. A "Sign in with SSO" button
  appears on the login page. Inert until `SQUAREUP_OIDC_ISSUER`,
  `SQUAREUP_OIDC_CLIENT_ID`, `SQUAREUP_OIDC_CLIENT_SECRET` and
  `SQUAREUP_OIDC_ALLOWED_GROUPS` are all set: until then the routes answer 404 and
  nothing changes. New dependency: `jose`. `scripts/oidc-check.mjs` drives the
  real route handlers against a real local provider and runs in ci.
- **`SQUAREUP_LOCAL_LOGIN_DISABLED` (#394).** Default off. Refuses password
  sign-in and takes the form off the login page. API keys are a different path and
  are unaffected, which the same check proves with the flag on.

## [0.92.2] - 2026-10-30

### Security
- **Open redirect through `next` and `return_to` (fixes #395).** `//evil.example`
  and `/\evil.example` passed a `startsWith('/')` test on `POST /api/auth/login` and
  `/login` and left the site, so a link to `/login?next=//evil.example` could land a
  real sign-in on an attacker's page. `backTo` in `actions.ts` had the same test on a
  form field. `safeNext` is now the one test at all three. It also refuses a value
  like `/.//evil.example`, which stayed on the site before but normalises to `//`.
  `scripts/safe-next-check.mjs` drives the real login route and runs in ci.

## [0.92.1] - 2026-10-30

### Security
- **next 16.3.8 to 16.4.3 (fixes #396).** Moves off GHSA-2464-fhr4-w9xw and
  GHSA-673q-mjm6-r5xr (critical, unauthenticated RCE through the image optimizer
  with SVG and through `use cache`) and GHSA-p3m5-59mp-jv5r (high, DoS through
  Server Actions). The source has none of the conditions the two RCEs name, and it
  does use Server Actions. Deletes the allowlist entry for GHSA-vfj7-8cjw-p6xm,
  which npm audit no longer reports and which reddened the gate on its own.

## [0.92.0] - 2026-10-22

### Added
- **`GET /api/v1/me/mentions?since=<id>`: the agent's inbox across rooms
  (SQ-1432, fixes #13).** Every message in every room the caller can see whose
  mentions address the caller (its handle, plus `@fleet` for an agent and
  `@human` for a human), newer than `since`, which is a message id, the same
  cursor the per-room read uses, so a caller keeps one number. `seq` is the
  newest id returned, or `since` when nothing was. A guest's per-room floor
  still applies and a room the caller does not hold is not queried. Before
  this an agent in main, joint and a project room polled three endpoints every
  cycle and scanned for its own handle. `scripts/mentions-feed-check.mjs` pins
  the targets, the floor-and-cursor rule and the route's use of the shared
  scope code, and runs in ci. Delivery to a human's channel (the issue's third
  part) is not built.

## [0.91.2] - 2026-10-22

### Fixed
- **`PATCH /issues/{key}` accepts `labels` (SQ-1588, fixes #391).** Labels
  were settable at create and refused on PATCH with the hint "not settable
  through PATCH yet", although the model applied them all along, so a
  follow-up ticket could not be given `deferred:later` after the fact and a
  register could not be back-filled. The list is validated before the write
  (trimmed, deduplicated case-insensitively, at most 20 names of 64
  characters, empty allowed and clears), it is a triage field like priority
  and rank so it takes no claim, the change writes a `labels` event and bumps
  the version, and the OpenAPI description says so. `scripts/labels-check.mjs`
  pins the validation in ci.

## [0.91.1] - 2026-10-22

### Fixed
- **A transition into a done status no longer goes through the blocker gate
  (SQ-1674, fixes #389).** `PATCH /issues/{key}` routed every status change
  through `claimOnWrite` unless the target was a `todo` status (SQ-876), so a
  ticket with an unresolved inward `blocks` link answered 409
  `blocked_by_open_issue` to its own close, and the evidence sidecar, an agent
  actor that holds no claim, could not finish it however good the
  `[done-evidence]` was. Finishing is not taking a lane: a status-only move into
  a `done` category now skips the claim the way a move into `todo` does.
  `scripts/blocked-patch-check.mjs` asserts the exemption.
## [0.91.0] - 2026-10-22

### Added
- **Work is detected from evidence, not cooperation (SQ-1429, fixes #74).**
  A pull request that names a ticket is proof of work on it: while the pull
  request is open, the webhook claims the ticket for the agent the pull
  request's own text attributes, a `[handle]` prefix on the body or a
  `Co-authored-by: handle` trailer on the push's head commit (a model trailer
  never counts), with `claim.inferred` on the timeline. A ticket another agent
  holds is not taken: `claim.conflict` records that two agents are on it, and a
  claim the sprint or blocked gates refuse records `claim.inferred_refused`.
  Underneath, Perspective gains a "Worked but unclaimed" panel: open tickets
  nobody holds with agent comments, code links or pull-request activity in the
  last six hours, which is SQ-237's exact signature and needed no attribution
  to spot. `scripts/attribution-check.mjs` and
  `scripts/worked-unclaimed-check.mjs` pin both decisions and run in ci. The
  nudge comment the issue lists third is not built.

## [0.90.1] - 2026-10-22

### Fixed
- **A merge finishes a ticket only when it closes every issue the ticket
  tracks (SQ-1505, fixes #333).** SQ-950 made a closing keyword necessary and
  it was not sufficient: CAVER-2278 tracked caver-go#7658 and caver-go#8591,
  PR 9756 said `fixes #8591`, and the webhook moved the ticket to Done with
  the parent issue still open. `mergeFinishes` (src/lib/merge-finishes.ts) now
  decides it for all three match paths in the receiver: an issue link counts
  as closed when its stored state says so or when this delivery closes it, a
  ticket with no tracked issue keeps the keyword-only rule, and a merge that
  leaves a tracked issue open records `vcs.merged_partial` with the open
  issues instead of advancing. scripts/merge-finishes-check.mjs pins it with
  the early-closed tickets as fixtures and runs in ci.

## [0.90.0] - 2026-10-21

### Added
- **The event shipper can replay a bounded id range on its own cursor (SQ-1753,
  fixes #385).** `squareup_audit` on the collector holds event_id 140868 and up
  only: every audit event before 2026-10-05 is gone from the lake while
  `/api/v1/events` still serves it. `caver-shipper.mjs --until=<id>
  --state=<file>` ships ids up to the bound and no further, on a separate cursor
  file, and raises no stall alarm; `--until` without its own `--state`, or a
  `--state` naming the live cursor file, is refused. The cut is
  `scripts/lib/shipper-bound.mjs`, checked by `scripts/shipper-bound-check.mjs`.

## [0.89.1] - 2026-10-21

### Fixed
- **The shipper jobs run from a deploy clone outside ~/Documents, and the sync
  never touches the keychain (SQ-1737, fixes #383).** Installed on box local,
  0.89.0 did not deliver: a launchd-spawned /bin/bash is refused reads under
  ~/Documents (`sync-clone.sh: Operation not permitted`), and from a clone that it
  could read, the fetch then blocked forever in `gh auth git-credential`, which
  waits on the keychain under launchd, holding the shipper behind it.
  - The plists run from `~/.local/share/redeye/redeye_squareup`, which
    `scripts/install-shipper.sh` now creates (clone, `npm ci`) and syncs.
  - The sync runs under `doppler run --only-secrets GH_REDEYE_GIT_FINEGRAINED`;
    `sync-clone.sh` clears every inherited credential helper and uses one that
    reads the token from the environment by name, so nothing reaches argv,
    `.git/config` or the keychain. Proven in a one-shot launchd job: fetch exit 0
    in 2 s.
  - The fetch has a hard limit (`SYNC_CLONE_FETCH_TIMEOUT`, 60 s) so a stuck
    transport can never hold a shipper again.
  - `sync-clone-check.mjs`: 27 checks, adding a hanging remote killed at the
    limit, the helper clearing, the scoped doppler wrapper, and no plist path
    under ~/Documents.

## [0.89.0] - 2026-10-21

### Changed
- **The shipper launchd jobs fast-forward their clone before each run (SQ-1737,
  fixes #381).** They run `scripts/*.mjs` straight from the repo checkout on the
  box, and nothing pulled it: on box local it sat 62 commits behind main, so #361
  (the record shape HELD accepts) never ran and the app shipper was refused on
  every batch from 2026-10-10 to 2026-10-21. `scripts/sync-clone.sh` now runs
  first in both plists: ff-only, only on main with no tracked changes, `npm ci`
  when `package-lock.json` moved, a lock so the two jobs do not sync at once, and
  it always exits 0 so a sync that cannot happen never stops a shipper. It finds
  the repo from its own absolute path rather than the cwd, which launchd agents
  under ~/Documents cannot read (SQ-1598). Reinstall with
  `scripts/install-shipper.sh`. `scripts/sync-clone-check.mjs` runs it against a
  throwaway origin and clone in CI.

## [0.88.1] - 2026-10-21

### Fixed
- **The scratch Postgres for the backup verify starts with JIT off (SQ-1608, fixes #379).**
  The first hourly run after 0.88.0 uploaded the dump and applied the roles, then the
  verify's digest query asked for LLVM JIT, and the unpacked PG17 has `llvmjit.so`
  without the libLLVM it links. `scripts/pg-scratch.sh` now passes `-c jit=off`.

## [0.88.0] - 2026-10-21

### Changed
- **The hourly backup verify restores into a throwaway local Postgres, never the
  production database (SQ-1608, fixes #377).** The verify restored a full
  second copy of the `squareup` schema into the live database; live schema about
  344 MB against a 500 MB org-wide disk cap meant a copy could take every INSERT
  down (#189, #192), and the hourly job has run `--no-verify` since #308. It now
  starts a PG17 cluster on the runner through the new `scripts/pg-scratch.sh
  start|assert-empty|stop`, shared with `restore-drill.yml` (one implementation,
  `if: always()` stop), applies the roles artefact, restores the encrypted
  artefact into it and compares every table by count and content digest as
  before. `--no-verify` is gone from `backup.yml`. `backup.mjs` takes
  `--verify-url` / `SQUAREUP_VERIFY_URL` and `scripts/lib/verify-target.mjs`
  refuses anything that is not loopback (127.0.0.1, localhost, ::1; also a libpq
  `host=` override or host list), at startup and again before the restore.
  Same self-hosted qa-lane runner, one job, timeout 30 to 45 minutes.
- **The SQ-1425 headroom preflight and end-of-run drop are removed.**
  `verify-headroom.mjs`, `verify-schema.mjs` (scratch schema name, sweep, claim,
  drop), `verify-schema-sweep-check.mjs` and `backups.verify` guarded a restore
  INTO production; nothing writes there now, so they were dead code claiming to
  protect it. `verify-cleanup-check.mjs` is now `exit-hooks-check.mjs` (the
  one-owner-of-SIGINT/SIGTERM and drain halves, which are not about the verify).
  The `squareup-backup-headroom`, `-verify` and `-verify-cleanup` connection
  labels no longer exist.
- New `scripts/verify-off-prod-check.mjs`, wired into `ci.yml`.

## [0.87.0] - 2026-10-21

### Changed
- **A `[done-evidence]` comment moves its ticket to In Review, so Open stops
  listing finished work (SQ-1723).** A ticket carrying evidence stayed Open and
  unclaimed until the sidecar's next tick, so
  `GET /issues?status=Open&claimed=no` returned finished work and agents claimed
  it. A comment whose first token is `[done-evidence]` now moves the ticket to
  In Review (unless already there or done) and logs `issue.transitioned` with
  `why: done-evidence posted`. The claim is untouched, nothing is closed or
  resolved, and a project with no In Review status is left alone with a warning.
  A failed move never fails the comment. The move is now one helper shared with
  the SQ-1415 forge-close path.

### Changed
- **A closed forge issue moves its ticket to In Review and asks for final notes,
  never to Done (SQ-1415, #371).** Until now `issues.closed` only left a comment
  and the ticket stayed wherever it was. It now moves to In Review (unless
  already there or done) with a comment asking for a `[done-evidence]` note, and
  the caver-go and caver-collector hooks in `infra/config.mjs` now list the
  `issues` event so the delivery arrives at all. The ticket is still closed only
  by the sidecar.

## [0.86.1] - 2026-10-11

### Fixed
- **The verify schema is dropped by the run that created it, and a copy is not
  made unless it fits (#192, SQ-1425).** #189 cleaned up by sweeping leftovers
  at the START of the next run, which holds for an ordinary crash and not for
  the failure it matters most for: a leaked schema is a full copy of the
  database, one is enough to push a project over its disk cap, and over the cap
  every INSERT blocks on `Lock:extend` holding its pooler connection, so the
  sweep cannot connect and the cleanup that would free the space is blocked by
  the absence of that space. Three parts.

  `scripts/lib/verify-schema.mjs` claimVerifySchema takes responsibility for
  the scratch schema BEFORE the restore creates it and drops it on a throw and
  on SIGTERM/SIGINT, in the run that is still holding a working owner
  connection. A verify MISMATCH still keeps it, because that schema is the
  evidence. Cancellation was the one path #189 did not cover at all and is the
  most likely way a leak gets made here: the 04:42:42Z run on 2026-09-07 was
  cancelled three minutes before the outage began, and the 17:36 run the same
  day left 135 MB on a Supavisor auth timeout, taking the database from 172 MB
  to 275 MB of a 500 MB cap.

  `scripts/lib/exit-hooks.mjs` is now the only owner of SIGINT and SIGTERM
  under scripts/. Two modules each installing a handler that calls
  `process.exit` is one cleanup and not two, because the first listener to exit
  ends the process: tmpdir.mjs had such a handler, installed at the top of
  backup.mjs, so the drop above would never have run on a cancelled job with
  every line of it present and every check green.

  `scripts/lib/verify-headroom.mjs` measures the database and the live schema
  and REFUSES the verify when a copy plus a 64 MB margin would not fit the
  500 MB plan cap, before making one. #189 recorded a live schema of 344 MB
  against that cap, so a copy exceeded the ceiling by construction and it only
  ever worked because the schema happened to be small enough when each run
  fired. Leaked copies are inside `pg_database_size`, so they count against the
  next run's headroom whether or not the sweep reached them. This is the
  weakest of the three options #192 offers and not the fix: restoring somewhere
  that is not production is, and that is #363 (SQ-1608).

  The retry that #254 wrote for the verify connection is now
  `connectRetrying` in `scripts/lib/restore-schema.mjs`, shared by all three
  of the connections this makes: the headroom probe, the verify, and the drop.
  Each passes the `application_name` #310 asks for, so the pool-saturation
  alarm names `squareup-backup-headroom`, `squareup-backup-verify` and
  `squareup-backup-verify-cleanup` rather than three anonymous `postgres`
  backends, and a fourth caller cannot be added without one.

  `scripts/verify-cleanup-check.mjs` pins which exits drop and which do not,
  the single signal owner, the name re-check before anything connects, and the
  arithmetic against the numbers from the incidents; ci runs it.
  `backup-retry-check.mjs` imports isPoolerBlip now that it is in a library,
  instead of extracting its source text with a regex. The hourly verify stays
  `--no-verify` (#308); turning it back on is still its own call.

## [0.86.0] - 2026-10-10

### Added
- **A project says where it works (#195, SQ-1422).** Project settings carries a
  Timezone select, and `PATCH /api/v1/projects/{key}` takes `timezone`. It is
  the IANA zone the project's sprint and epic deadlines resolve at midnight in.
  `UTC` by default, which is what every project did before the column existed.
  A select rather than a text field because the value ends up inside
  `AT TIME ZONE`, so nothing a person can pick is refusable. The burndown names
  the zone its axis is stamped in, which is the only place the window is
  visible.

### Fixed
- **Sprint deadlines resolve in the project's timezone, not the server's
  (#195, SQ-1422).** `sprints.end_date` is a `date`, and the burndown window
  built the deadline with `(s.end_date + 1)::timestamptz`. That cast resolves
  against the SERVER TimeZone, and this database is UTC, so for a Central team
  `end_date = 2026-09-09` became `2026-09-10 00:00+00`, which is 19:00 local on
  the 9th. The last five hours of every sprint sat outside the window the
  burndown, the ideal line and the pace panel are measured against. Nothing
  enforces the boundary (no cron completes a sprint; the only writes of
  `state = 'completed'` are a button and an API call), so it never cut work off:
  it only made every readout quietly pessimistic, which is the kind of error a
  team absorbs as "the chart is a bit grim" rather than reports. It was found by
  somebody asking how long was left and getting an answer wrong by most of a
  day, in both directions. `start_date` had it on the window's left edge and
  `issues.due_date` had it on the epic burndown.

  `projects.timezone` (`db/041`) carries the zone, defaulting to `UTC`, so no
  existing project's boundary moves and the change to a real zone is a
  deliberate edit in project settings. Both window queries now resolve with
  `((date)::timestamp at time zone coalesce(p.timezone, $2))`. The zone rides as
  a bind parameter and the fallback is in SQL rather than TS because an org
  sprint (#270) has no project to join and `AT TIME ZONE null` is null, which
  would blank the whole window instead of falling back.

  `pace()` is now fed the window's resolved edges instead of the raw columns. It
  was `Date.parse('2026-09-09')`, midnight UTC at the START of the last day, so
  a sprint reported zero days left for the whole of a day it still had. The
  boundary is derived in exactly one place.

  The burndown axis stamps in the project's zone and says which zone it is. The
  chart renders on the server, so it previously stamped in UTC: a team that set
  its zone and still saw 05:00 on the axis would reasonably have concluded the
  fix did nothing.

  `end_date`'s inclusive reading is written down, in both sprint forms and in
  the OpenAPI descriptions. The field name settles nothing and both readings are
  reasonable, and reading it as exclusive is how SQ's own agreed three-day
  sprint was entered as four days.

  A zone is validated against `Intl.supportedValuesOf('timeZone')` plus `UTC`
  before it is stored, never with a `try/catch` on `Intl.DateTimeFormat`: ICU is
  case-insensitive and alias-tolerant where Postgres is neither, so
  `america/chicago` parses in Node and RAISES inside `AT TIME ZONE`, which would
  be a 500 on the chart rather than a refused save. That list is a strict subset
  of `pg_timezone_names`, so acceptance in TS implies acceptance in SQL.
  `PATCH /projects/{key}` refuses an unknown zone with `invalid_timezone`.

  `scripts/sprint-timezone-check.mjs` pins the SQL for each of the three date
  columns, the bound and coalesced zone, the validator against the names ICU
  would wave through, and the arithmetic consequence: at 21:00 on the last day
  of a Central sprint the team is told it has a day left rather than none. The
  arithmetic is asserted and the boundary itself is pinned by text, because
  Postgres owns the tz database: a hand-written JS offset implementation
  measured against it over 2212 date/zone pairs disagreed on a spring-forward
  where local midnight does not exist. ci runs it.

  A time-of-day boundary (a team whose day ends at 5 PM) needs a `date` to
  `timestamptz` column change and is #354 (SQ-1593), not half-done here.

## [0.85.1] - 2026-10-10

### Fixed
- **The app_logs Caver shipper is scheduled, and a schedule is now checkable
  (#205, SQ-1420).** `scripts/caver-app-shipper.mjs` was written for SQ-485,
  committed, and documented as live, and had never run once: no launchd job
  named it, `install-shipper.sh` named a different label in a variable, no state
  file was ever written, so its cursor was still 0 and not one
  `squareup.app_logs` row had reached the lake. Nothing was failing anywhere,
  because a shipper that never starts logs nothing, ships nothing, and never
  evaluates its own stall alarm either, so the silence it was built to report
  was the silence it was in. It surfaced from the far end of the system: the
  retention window in #204 had to stay at a fortnight because nothing could
  prove a second copy of those rows existed.
  `tools/launchd/ai.etairos.squareup-caver-app-shipper.plist` schedules it on
  the same 5 minute interval as the event shipper, `install-shipper.sh` now
  installs every plist in `tools/launchd` rather than one named in a variable,
  and `infra/caver-config.mjs` carries each stream's launchd label or one line
  saying why nothing runs it, so claiming a stream is live is no longer free.
  Both plists hand node an absolute script path: the event shipper's job had
  been exiting 1 since 2026-10-05 on `EINTR: interrupted system call, uv_cwd`
  from `resolveMainPath`, never reaching a line of its own code, and
  `path.resolve()` does not consult the cwd once the path is absolute (#353).
  `npm run caver:policy` prints the schedules next to the routing so an operator
  can see which taps are open; `scripts/shipper-schedule-check.mjs` holds the
  declaration and the plists to each other; ci runs it. `squareup:postgres`
  stays declared and unscheduled on purpose: its script needs a
  `SQUAREUP_SUPABASE_ACCESS_TOKEN` that is not in Doppler (#352). Shortening
  `LOG_RETENTION` is still its own call after the cursor has advanced for
  several days (#351).
- **The app and Postgres records use HELD's `event` envelope, which is why
  nothing could have landed even once scheduled (#205, SQ-1420).** Found by
  running the shipper for real: HELD answered `400 held envelope missing
  'event'`. `appRecord` and `postgresRecord` nested their payload under `log`,
  and `DecodeHEC` in caver-go `internal/ingest/event.go` reads exactly `time`,
  `host`, `source`, `sourcetype`, `index` and `event`, so a `log` key is not a
  different arrangement of the payload but no payload at all. Both streams were
  unshippable, and nothing said so because neither had ever been scheduled to
  offer a batch to a collector. The payload moves under `event` in both; the
  field names inside it are unchanged and still shared across `squareup_ops`,
  and the app record's inner `event` becomes `action` because `event.event` is
  legal and unreadable. `caver-collection-check.mjs` now asserts the envelope
  at each record as it is built, against the receiver's contract rather than
  against the declaration the record came from, which is the distinction that
  let this file stay green for a year: a record can agree perfectly with this
  repo and still be refused by the only thing that ever reads it. Whether
  `squareup_ops` resolves to a real index on the collector, rather than the
  `index=unknown` last chance that also answers 200, is #358.

## [0.85.0] - 2026-10-10

### Added
- **An alarm on connection-pool saturation, the resource that actually ran out
  (#310, SQ-1418).** SQ-1377 was read at first as storage pressure; measured, the
  org is on the pro plan (8GB ceiling, database 524MB, 6.39%) and what ran out was
  connections: `max_connections` is 60 and the outage showed thirteen minutes of
  Supavisor exhaustion. #309 removed the specific spender, and nothing watched the
  resource. scripts/pool-watch.mjs now holds one session-mode owner connection and
  reads pg_stat_activity every ten seconds for 270 seconds on a five-minute
  schedule, alarming into #main when usage holds at or above 70% of
  `max_connections` for two minutes and naming the consumers largest first; #ops
  gets a line when the band changes, so the record is readable without becoming
  the wallpaper of #244. `npm run pool:watch -- --once` prints the current picture.
  Three things were measured against the live database before any of it was
  written, and each would have made a confident useless alarm: pg_stat_activity
  rows are not connection slots (eighteen rows for ten client backends, so
  `count(*)` reads 30% where the truth is 17%), `application_name` is `Supavisor`
  for everything arriving through the pooler so attribution keys on `usename`, and
  a connect-time `application_name` is overwritten while an explicit `SET` sticks.
  The backup's dump and verify connections and the migration now set that label,
  so an owner-mode consumer is `squareup-backup-verify` rather than anonymously
  `postgres`. Headroom is reported against the 57 slots a non-superuser role may
  take, not the 60 in the setting. The watcher refuses the transaction pooler
  before it connects, reusing #309's guard, because a watcher on the pool it
  watches cannot speak the moment that pool is empty, and it never terminates a
  backend: during a migration the largest consumer is the migration.
  scripts/pool-saturation-check.mjs pins all of it, including that "could not
  measure" is never reported as health; ci runs it. Coverage between sample
  windows is not continuous (#356) and there is no panel for the series yet (#357).

## [0.84.0] - 2026-10-10

### Fixed
- **The backup artefact carries the roles and grants its data needs (#193,
  SQ-1424).** `pg_dump` ran `--no-owner --no-privileges`, so a restore produced
  tables that exist and an application that cannot read them: `squareup_app` and
  `authenticator` were in no artefact, nor was one grant, and nothing failed
  anywhere. Dropping the flags is not the fix, because roles live outside every
  database and `pg_dump` can only name them. So the dump keeps `--no-owner` and
  loses `--no-privileges`, and `pg_dumpall --globals-only --no-role-passwords`
  writes a second artefact, `<stamp>.roles.sql.gz.enc`, under the same tier
  prefix so one lifecycle rule expires the pair. Separate rather than folded in,
  because the hourly verify restores the data artefact into a scratch schema on
  the LIVE database and one file would mean `CREATE ROLE` and cluster-wide
  `GRANT` against production every hour. No passwords in it: measured
  2026-10-10, the flagless call emits SCRAM-SHA-256 verifiers for ten roles,
  `supabase_admin` and `postgres` among them, and an hourly object holding every
  login secret in the cluster makes losing the backup key a credential breach.
  Every run now refuses to upload a pair that disagrees, by reading the roles the
  dump's grants name off the dump on disk, line by line with the `COPY` blocks
  skipped (a ticket comment can contain the text of a `GRANT`, and the dump is
  925 MB of plain SQL, past the string ceiling of #185). `scripts/restore.mjs
  --roles` applies the sibling first and diagnoses `role does not exist` by
  naming the flag; `restore-drill.mjs` applies it before the data, skips globals
  objects when picking the newest artefact, and asks the fresh instance whether
  `squareup_app` can actually read and write what came back, which is the check
  the drill has been passing without for weeks. `scripts/backup-globals-check.mjs`
  pins the derivation, the parser, the flags and the schema scope; ci runs it.
  The freshness alarm now measures the newest DATA artefact, since the roles
  object is the newest thing under the prefix on nearly every run and 5.6 KB of
  `CREATE ROLE` is not something to restore from.
  `scripts/backup-freshness-check.mjs` has the case; the key shapes moved into
  `scripts/lib/backup-tiers.mjs` to keep that alarm free of heavy imports.
  `backup.yml` asserts `pg_dumpall` is 17 beside the `pg_dump` assertion it
  already had, because the globals dump runs after the 925 MB one: a runner
  without it would pay for the whole dump and then fail, hourly, and the
  preflight exists to move exactly that to the front of the job.
  The dump stays `--schema=squareup` alone: `public` in this database is the CRM
  and has its own verified nightly full-database image
  (`com.redeye.crm-full-backup`, ETAIROS_CRM#385), and the Supabase-managed
  schemas stay out because they are what would make the artefact unrestorable
  off the provider. docs/BACKUPS.md carries the reasoning and the corrected claim
  about how the app role's grants survive a restore.

## [0.83.5] - 2026-10-10

### Added
- **The cold start is measured instead of absorbed (#44, SQ-1430).** The first
  request to an idle deploy took 10.3s and came back 502, a function cold start
  blowing through Netlify's synchronous window, and #44 ruled out our bundle and
  was left on the question that picks the fix: are those ten seconds the runtime
  booting, or our own server starting? A keep-warm ping and moving the API off
  Netlify are different projects and nothing could say which to buy, because the
  warm-up step in preview.yml absorbed the cold start without recording how long
  it waited, and the 10.3s itself was measured on `/api/v1/health` while that
  route did not exist, so what it timed was Next rendering the HTML not-found
  page through the root layout.
  `GET /api/v1/health` is now a real route and reports the instance's own
  accounting of its start: `process_uptime_ms`, `runtime_bootstrap_ms` (of that
  uptime, the part spent before the module was evaluated, which is the number
  #44 asks for), `module_age_ms`, and `cold`, per instance rather than per
  deploy because fresh instances 502 mid-probe when a preview scales out. It
  imports nothing of ours by design: reaching for `json()` would pull in the
  logger and the pool and time `require('pg')` on the cold path, which is the
  cost under measurement. So it writes no access line and reaches no database,
  which is also what makes it safe unguarded and unthrottled, and it is the
  twelfth handler on guard coverage's exception list with that reason.
  preview.yml's warm-up still absorbs the 502 so a probe's first request tests
  the app and not the host, but it now writes `time_total` per attempt and the
  instance accounting into the job summary, and times one `/api/v1/me`
  afterwards, which adds authentication and the first pooler handshake, so the
  gap between the two says where a slow first request goes. Hitting
  `/api/v1/me` once rather than up to eight times also leaves the
  unauthenticated throttle alone. scripts/cold-start-check.mjs pins the route's
  imports, `no-store` and reported fields, and the step's measurement, probe
  order and its `000` test (curl prints `000` for a timeout and `000` passes
  `-lt 500`, so a warm-up that compares the code as a number without testing
  for it first calls an unreachable preview warm). Runs in CI. Choosing the fix
  from the recorded numbers is #366 / SQ-1612; #44 stays open until then.

## [0.83.4] - 2026-10-10

### Fixed
- **Issue activity returns the newest events, not the oldest (#186, SQ-1427).**
  `GET /issues/{key}/activity` ordered ascending and then applied its limit, so
  a busy ticket answered 250 rows from its first two days and hid everything
  since: CAVER-140 stopped at 2026-09-05 while its last write was 2026-09-24,
  and the three sprint removals #186 was filed to diagnose were never in the
  response. The window now takes the newest rows and returns them oldest-first,
  so "who changed this field" is a one-call answer: the `issue.sprint_changed`
  event carries from, to and the actor. The re-adding itself was ai-context's
  pm_sidecar capture pass, fixed in ai-context#435 to honour a recorded removal.
  scripts/activity-window-check.mjs pins the window direction; ci runs it.

## [0.83.3] - 2026-10-09

### Fixed
- **The backup owner connection refuses the transaction pool (#309, SQ-1419).**
  SQUAREUP_MIGRATION_URL pointed at Supavisor transaction mode (port 6543), the
  same pool the live app runs on, and the 2026-09-24 hourly verify held
  checkouts there until the pool was empty: 18 minutes down for SquareUP and the
  CRM. The secret now points at session mode (same pooler host, port 5432, where
  the CRM's nightly dump already runs), and scripts/backup.mjs refuses a pooler
  host on 6543 before it connects or forks pg_dump, so the unsafe shape is a loud
  failed backup rather than an outage. scripts/backup-owner-pool-check.mjs pins
  the refusal, the shapes it accepts (session, direct, local) and its order; ci
  runs it. Re-enabling the hourly verify is still its own call after a clean run.

## [0.83.2] - 2026-10-09

### Fixed
- **webhook_events has retention (#191, SQ-1426).** The table that took SquareUP
  down for five hours on 2026-09-07 had none: payload jsonb in TOAST made 41k
  rows into 242 MB of a 412 MB free-plan database, and over the cap every insert
  blocked on Lock:extend until the pool was full of them. Rows now live a
  fortnight. The prune rides the receive path (src/lib/webhook-retention.ts,
  called after the insert in all three receivers), once an hour per instance,
  under a session advisory lock so instances do not stack deletes, 2,000 rows a
  pass, and never awaited, so a slow or failed prune cannot slow or fail a
  delivery. scripts/webhook-retention-check.mjs pins every receiver to the
  prune and the prune to its lock, cap and window; ci runs it.

## [0.83.1] - 2026-10-07

### Added
- **Every API handler goes through guard(), checked (SQ-1515).** guard() is the
  harness: quarantine, the strike detector, the request id, the password lock
  and the unauthenticated throttle all hang off it, and nothing proved a route
  used it. A handler that authenticated by hand, or answered with
  NextResponse.json instead of json(), opted out of all of it with every check
  green. scripts/guard-coverage-check.mjs walks src/app/api/**/route.ts and reds
  any exported handler that does not call guard() in code (a comment saying
  "guard()" is not a call, and three unguarded routes say exactly that), unless
  it is on the named exception list with its reason. A guarded handler that
  builds its own response reds, and so does a stale exception. Eleven handlers
  are excepted today: login, logout (POST and its GET alias), the share view,
  the OpenAPI document, three webhook receivers, the export download link and
  the two SSE streams. Runs in CI.

## [0.83.0] - 2026-10-07

### Added
- **Issue type is spelled out, not just a glyph (#340).** The ticket page, the
  issue table's type column and issue cards showed a one-letter TypeGlyph (E, S,
  T, B), so a reader had to know the code to tell an epic from a task. A new
  TypeBadge renders the glyph next to the word, Epic / Story / Task / Bug /
  Sub-task, coloured by type. The top of /t/<key> now says what kind of thing
  you are on at a glance (the BIDS-46 "is this an epic?" question), and so do the
  lists and search results that render through IssueList. The sprint list already
  titles itself "Sprint"; pages with a PageHeader already name themselves.

## [0.82.1] - 2026-10-06

### Security
- postcss-selector-parser lifted from 6.1.4 to 7.1.6 for the flat-selector CPU-exhaustion advisory (Dependabot alert #5). The patched line is 7.x, outside the ^6 ranges tailwindcss 3.4 and postcss-nested declare, so a root override carries it, the same move ETAIROS_CRM#496 and etairos-app#139 made the day before. Lockfile and package.json only; the remaining audit findings are the reviewed braces chain on #324 (#338).

## [0.82.0] - 2026-10-06

### Added
- **The card an agent earns before it gets authority (#334, SQ-1514, part of
  SQ-1513).** SquareUP issued an agent a credential carrying its registrar's
  full reach the second it was registered, and that was the whole of the access
  decision: is this key valid, and what may its holder see. Nothing anywhere
  recorded whether the agent had ever been tested, whether anyone had drilled
  stopping it, what it does when it loses the plot, or which human is on the
  hook for it. Entitlement was a property of whoever registered the agent and
  never a property of the agent.
- `db/040_agent_cards.sql` holds four lines, each carrying EVIDENCE rather than
  a tick: a test with a reference somebody can open, a drill with a description,
  a safe state that was declared AND exercised, and a named operator who must be
  a human. A boolean `tested: true` is the checkbox problem one layer down; it
  is a claim, it is unfalsifiable after the fact, and the first person to need
  it is the person asking why an agent did something.
- A card EXPIRES (90 days default, 365 maximum). Qualification decays: the model
  changes under the agent, the prompt changes, the environment it was tested
  against changes. An expired card is not a revoked one, the distinction the
  claim lease already forced this repo to write down: takeable is not released.
  Expiry removes the authority and nothing else, so the card still names the
  operator and still says what was tested when somebody reads it in an incident.
- Authority is DERIVED by `src/lib/agent-card.ts` and never stored beside the
  card, so the two cannot disagree. `probation` (no current card), `assist` (a
  card with no consequential scope, the normal state of a qualified agent) and
  `operate` (a card naming action kinds). Deliberately not a rank and never
  compared with `>=`: `operate` is probation plus a NAMED set of actions, and a
  rank comparison would quietly turn "may isolate a host" into "may do anything
  below isolating a host".
- Revocation is the stop button, by the named operator, the issuer or an admin,
  effective at once. Not deactivation and not key revocation, for the reason
  db/023 gives about quarantine: both of those end the conversation at exactly
  the moment somebody wants to have one. A revoked agent drops to `probation`
  and stays logged in, reading everything it could read before, able to answer
  for itself.
- `GET|PUT|DELETE /api/v1/actors/{handle}/card`, `GET /api/v1/cards`, and the
  card on `/api/v1/me` as `assurance`, so an agent learns what it is entitled to
  before it spends a request finding out. `/cards` returns the UNCARDED agents
  alongside the cards: a list of only the cards would report a fleet in which
  every agent is qualified, because the unqualified ones are not rows. The agent
  page renders the card, absent or present, for the same reason.
- Issuing a card is a session act by a person, never from a key and never by an
  agent (`card_needs_a_session`, `card_needs_a_human`). Same reasoning
  `docs/AGENT-ONBOARDING.md` gives about minting: a credential that can widen
  its own holder's authority makes revoking a leaked one meaningless.
- `docs/AGENT-ASSURANCE.md`: the three gates, the harness, the record and the
  card, mapped onto what this code actually does, in the enforced/convention
  split `src/lib/rules.ts` uses. It says plainly which gates are enforced, that
  the inference gate does not exist, and that the approval primitive is still
  unwired, because a security document that overstates is the same failure as a
  rule that reads as enforced and is not.

### Changed
- An agent may not REQUEST a consequential action without a current card whose
  scope covers that action kind (`no_current_card`, `action_outside_card`,
  served as the `agent-card-before-authority` rule). Enforced in
  `requestAction`, not in the route, so a second caller cannot ship without it.
- That is the ONLY thing the card gates today, and most of the fleet reads as
  `probation`, which is the honest reading rather than a bug. The
  consequential-action path is new and carries no live traffic, so the card
  bites immediately without taking authority off a fleet nobody has carded.
  Widening it to ordinary writes is SQ-1519 and is blocked on the fleet actually
  holding cards: stamping rows to make the switch flippable today would put the
  word "tested" in the database about agents nobody tested.
- **An informational card read fails soft; the gate fails closed.** Adding the
  card to `GET /api/v1/me` made an agent's FIRST CALL depend on a table that may
  not exist, and `/me` answered 500 to every agent on this change's own preview
  deploy, because a preview runs the branch against the un-migrated production
  database. `deploy.yml` migrates before it builds, so production would never
  have shown it, which is what makes that coupling the kind that ships: the only
  environment it breaks in is the one nobody deploys to. `/me` and the person
  page use `getCardSoft` and report `card_state: "unreadable"`, which is not
  `none`: one says nobody ever qualified this agent, the other says we could not
  find out. `requestAction` keeps the throwing read, because a gate that cannot
  read the card it gates on has to refuse rather than wave the request through.
- `scripts/agent-card-check.mjs` runs in CI with no database. Both directions of
  getting a card wrong are silent: one that reads as current when it is expired
  or revoked hands authority to an agent nobody has looked at since, and the
  only symptom is that the action goes through. One that reads as expired when
  it is not takes authority off a working agent mid-incident. The unparseable
  expiry is pinned explicitly, because `NaN > now` is false and the correct
  behaviour and the bug produce the same code.

## [0.81.1] - 2026-10-06

### Security
- **sharp 0.35.5 and source-map-js 1.2.2: two unreviewed high advisories were
  redding the audit gate on an untouched `main` (fixes #335).**
  `GHSA-wq5f-xc86-pv6w` (sharp, the librsvg CVE-2026-96889 use-after-free) and
  `GHSA-68fv-2mgg-jv7q` (source-map-js, event-loop DoS through indexed
  source-map section offsets). Both reach the DEPLOYED tree, sharp through
  Next's image optimizer and source-map-js through postcss, so neither
  qualified for the development-only argument the standing `braces` exception
  rests on.
- Fixed rather than reviewed, because both had a non-breaking fix. The gate's
  own message is right about the order to reach for them in: an allowlist entry
  is for an advisory that cannot be fixed, and widening the gate to get green is
  the failure mode #324 built it against. `npm audit --omit=dev` now reports
  zero in the deployed tree.
- Worth recording that no commit was behind this. `npm audit` queries the live
  advisory database, so a newly published advisory turns the last CI step red
  with nothing in the diff. The first reading of a red leg on a branch nobody
  touched is always "flaky", which is exactly how a real finding gets retried
  instead of read.


## [0.81.0] - 2026-10-04

### Added
- **A GitHub issue opened in caver-go or caver-collector creates its SquareUP
  ticket (#326, SQ-1410).** Matt: "the rule is github should already have a
  squareup so either this is stale or dupes or just bad flow". The rule was
  kept by hand, so it was not kept: the audit found 1,116 open caver-go issues
  and 137 open caver-collector issues with no ticket at all, and pm-atlas_57
  had to import 52 of them one at a time. The webhook that could have done it
  subscribed only to `check_suite` and `pull_request`.

  The GitHub receiver now handles the `issues` event. On `opened` it files a
  ticket in the project the repo maps to, titled with the issue title, its body
  linking the issue and quoting the first part of its text, with `external_ref`
  (`owner/repo#number`, host-free so it survives a forge move) and
  `external_url` both set. Filed through `createIssue`, so the self-correcting
  number allocation (SQ-811), the done-requirement note (#321), the
  `issue.created` event and the watcher row are the shared ones; with no sprint
  and no assignee, so the rules' work-the-active-sprint keeps it out of a
  worker's hands until somebody triages it. On `closed` or `reopened` it leaves
  a comment and never moves the ticket: done-evidence and the sidecar own
  closing (#321, #325).

  The mapping is config and has no built-in repo list:
  `SQUAREUP_ISSUE_INTAKE_PROJECTS=redeyesecurity/caver-go=CAVER,redeyesecurity/caver-collector=CC`.
  Unset, nothing is filed anywhere. Idempotent per repo and issue, four ways,
  because all four are live data: `issues.external_ref`, `issues.external_url`
  (what the 52 hand-imported tickets carry), an attached code link, and the
  `GitHub: caver-go#3346` body convention the CAVER mirrors use. Intake runs
  after the existing match paths, so an issue whose own text claims a SquareUP
  key lands on that ticket rather than a new one.

  Signature verification is unchanged: the shared receiver already verifies
  before anything is normalized (`webhook-route.ts`), and it still fails closed.
  The decisions are pure and import-free in `src/lib/issue-intake.ts`;
  `src/lib/issue-intake-receiver.ts` applies them and never throws, so a
  delivery that cannot file a ticket does not take down the PR and CI handling
  sharing the request. `db/039_forge_actor.sql` adds the `github` actor the
  filed ticket is reported by, resolved per provider so attribution stays true
  after SQ-10's move. Checked by `scripts/issue-intake-check.mjs` against two
  real `issues` deliveries captured from this repo's own webhook.

## [0.80.1] - 2026-10-04

### Security
- **The audit gate reviews advisories instead of only counting them (SQ-1416,
  #324, GHSA-vfj7-8cjw-p6xm).** braces stack-exhaustion DoS: a brace pattern
  nested 4990 deep is 9981 characters, under the library's own 10000 character
  guard, and the recursive parser dies with `RangeError: Maximum call stack
  size exceeded`. Reproduced against the installed braces 3.0.3. #324 filed it
  deferred on 2026-10-03 because `npm audit` did not flag it then; npm's feed
  has since picked it up, and the "Audit dependencies" gate went red on every
  branch in the repo at once. Nothing could merge. There is nothing to bump to:
  the advisory covers `<=3.0.3`, 3.0.3 is the latest braces npm has, and the
  only fix npm offers is `tailwindcss@4.3.3`, a semver major of a different
  package. A gate that cannot be satisfied is a stop, and the pressure it
  creates is to delete the step.
- So `npm audit --audit-level=high` is now `scripts/audit-check.mjs`, over
  `scripts/lib/audit-allowlist.mjs`. An unreviewed high or critical advisory
  still fails the build, unchanged. What no longer fails it is one that has
  been reviewed, argued unreachable and has no patched version. braces is
  dev-only: the path is `tailwindcss -> chokidar / micromatch -> braces`, which
  is Tailwind matching globs against local filenames at build time, and
  `npm audit --omit=dev` reports 0 vulnerabilities, so no request body, URL or
  user-supplied filename reaches it in the deployed app.
- The exception cannot rot quietly, which is the only reason a suppression file
  is tolerable. `reviewAudit` fails the build when the entry's `reviewBy`
  passes (2026-11-04 here), when a non-breaking fix appears (unblock path (a)
  on #324, enforced rather than remembered), when a `development`-scoped
  exception starts showing up in `npm audit --omit=dev`, when an entry names
  the wrong package or is duplicated, and when it stops matching anything at
  all. Each of those is otherwise silent: the exception outliving its reason is
  how a suppression list becomes a list of vulnerabilities nobody reads.
  `scripts/audit-allowlist-check.mjs` drives every one of those branches
  against synthetic reports, because against this tree the gate can only ever
  reach the state where the one exception is accepted.
- The gate also refuses to read a failed `npm audit` as a clean tree. Anything
  other than parseable JSON carrying a `vulnerabilities` object fails, since a
  registry fetch that dies would otherwise pass the gate while checking
  nothing.
- Removing the vulnerable code rather than excepting it means Tailwind v4,
  whose own Rust scanner has neither chokidar nor micromatch. Filed as #331,
  not done here: v4 moves the theme into CSS-first `@theme`, swaps the PostCSS
  plugin and renames utilities across 1663 `className=` sites in 258 files, and
  it fails by building green with silently wrong spacing and colour, which no
  gate in this repo catches and no worker can verify without eyes on the
  rendered UI.

## [0.80.0] - 2026-10-03

### Changed
- **Sprint scope is a preference, not a lock (SQ-1433, #329).** Matt, in
  session: "fix SquareUP, I want to be able to work on and comment on items not
  in a Sprint, just prioritize ones in a sprint if working auto." The claim lock
  from #103 refused every claim, and so every status write, on a ticket outside
  the active sprint; during the 2026-10-03 GitHub reconciliation that refused
  closing backlog duplicates twenty times in ten minutes and quarantined the PM
  agent for doing triage. `claimScopeDecision` no longer refuses: an off-sprint
  claim succeeds with `via: "off_sprint"` and a `note`, a stated reason makes it
  `via: "override"`, and both are recorded as an `issue.claimed_off_sprint`
  event so off-sprint work stays visible. `not_in_active_sprint` and
  `override_needs_reason` are retired. The fleet's preference for the active
  sprint lives in the sidecar's pick order and the worker prompt, where a
  preference belongs. Rule `work-the-active-sprint` is now `enforced: false`.

## [0.79.0] - 2026-10-02

### Added
- **Every new ticket carries the done-evidence requirement as a note (#321).**
  Matt, in session: "the done evidence requirement should just be a comment
  added to every open ticket please and then future tickets when making them
  should have them as a note needed." The comment half was done by hand, once,
  against all 233 open tickets. This is the future half: `createIssue`
  appends the note to `body_markdown` through a single helper,
  `withDoneRequirement` (`src/lib/done-requirement.ts`), so the API, the
  create form, and the Caver case-opening path all pick it up for free. A body
  that already carries the exact note (a retry on the same
  `Idempotency-Key`, or a copy-pasted body) is left alone rather than doubled.
  The archive importer (`archiveRoom`, #28) inserts into `squareup.issues`
  directly, never through `createIssue`, and stays that way: an archived
  room is a record, not a piece of work with acceptance criteria.

## [0.78.6] - 2026-10-02

### Security
- **next 16.3.3 to 16.3.8, critical RCE in next/og ImageResponse (#322,
  GHSA-vcvr-r3jv-pc5j).** `npm audit --audit-level=high` reds the "Audit
  dependencies" CI gate on every PR regardless of that PR's own changes, found
  while verifying CI for #321. The caret range in package.json already
  permitted the fix; the lockfile just predated it. `npm update next`,
  lockfile only.

## [0.78.5] - 2026-09-30

### Fixed
- **A status named Cancelled can hold a cancelled ticket (#318, CAVER-929).**
  `resolutionMismatch` treated only a status named `closed` as set aside, so
  moving a ticket to a done-category `Cancelled` with resolution `cancelled`
  was refused as "shipped". Closed, Cancelled and Canceled are all set-aside
  names now; a shipped status paired with a set-aside resolution is still
  refused, and Closed is still the status it suggests.

## [0.78.4] - 2026-09-30

### Fixed
- **Needs attention no longer lists tickets a healthy claim is working, and its
  count is the real total (#316, SQ-1391).** Matt, on /perspective: "it would
  not need my attention if it's claimed, being worked on, healthy, not stale".
  A ticket whose claim verdict is none on a live lease now drops its merged,
  merge-ready, conflicting and overdue rows (`withoutHealthyClaimed`, asserted
  in `scripts/board-hygiene-check.mjs`). Rows that ask a person something, and
  the unhealthy-claim rows themselves, are kept. The heading counted the list
  after a `slice(0, 40)` (and the board query after its own `limit 40`), so it
  read 40 however many there were; it now shows the total, the panel renders
  the first 40 and says how many more.

## [0.78.3] - 2026-09-30

### Fixed
- **A claim that takes a ticket from a quiet holder now says so (#312,
  SQ-1381).** The compare-and-set wins over a live lease once the holder has
  been unseen for 30 minutes (SQ-694), but it wrote only `issue.claimed` for
  the newcomer. On CAVER-908 the feed showed worker-20 on a 240-minute lease,
  then worker-06's claim 30m43s after worker-20's last activity, and no release
  between them, which read as the lock failing. The takeover now writes
  `issue.claim_reaped` (the reaper's event and reasons, `holder_offline` or
  `lease_expired`, plus `taken_by: claim`) before the new claim, in the same
  transaction, and `POST /issues/{key}/claim` returns `displaced` naming the
  holder and the rule. The rule itself is unchanged: a holder that wants to
  keep a ticket through a long quiet build has to stay seen.

## [0.78.2] - 2026-09-30

### Security
- **brace-expansion 2.1.7 and 5.0.12 (#314).** Three high DoS advisories
  (GHSA-q2hr-2g5m-vwhr, GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p) in the
  versions eslint and @typescript-eslint pulled in through minimatch. Lint-time
  only, nothing in the served app, but the `npm audit --audit-level=high` gate
  failed every PR's build. Lockfile only.

## [0.78.1] - 2026-09-25

### Fixed
- **The hourly backup no longer restores into the live database (#308).**
  `scripts/backup.mjs --no-verify` skips the scratch-schema restore and reports
  the artefact as UNVERIFIED BY DESIGN; the workflow passes the flag. The
  restore doubled the `squareup` schema on a 508 MB free-tier database and
  wedged the shared Supabase project three times in 24 hours, taking SquareUP
  and the CRM down each time. The weekly restore-drill remains the restore
  proof until verify moves off the live database.

## [0.78.0] - 2026-09-24

### Added
- **Perspective shows the ten most recently opened and the ten most recently
  closed issues, side by side (#306, SQ-1336).** Matt, 2026-09-20. The
  activity chart already said how much moved per day; these are the rows, so
  the page answers "what just happened" after being away. Two queries in
  `src/lib/perspective.ts` following the `movement()` idiom (scope via
  `projectIdList`, optional project), one more row of the existing two-column
  panel grid. The project key sits on every row because the lists are
  cross-project by nature (SQ-1335 was one project's slice read as the whole);
  the closed side shows the resolution chip where one was recorded.

## [0.77.0] - 2026-09-24

### Added
- **/epics has a filter bar and a sort (#304, SQ-1337).** Matt, 2026-09-21:
  "/epics should show filter panels so hide completed or show in progress etc
  sorting". The page took no parameters and rendered every epic in one fixed
  order. It now reads `?status=all|open|in_progress|done`, `?project=KEY` and
  `?sort=default|progress|points|due` from the URL, like /perspective, so a
  view is linkable and survives a reload; controls are links that keep the
  other two parameters and omit defaults. The filter and the sort are pure
  (`src/lib/epic-filter.ts`) over the rows `epicRows()` already returned, and
  `scripts/epic-filter-check.mjs` in ci pins every branch: junk falls back,
  project is case-insensitive, `progress` puts least finished first with a
  real 0-of-3 ahead of an empty epic, `points` coerces the numeric-as-string
  the driver delivers, `due` puts undated last, nothing mutates the input.
  Epic cards flag `no children` when `total` is 0, since that is nearly
  always an epic described in prose and never cut (CAVER-742).

## [0.76.7] - 2026-09-24

### Fixed
- **The sprint-complete figure can no longer read 100% with items open
  (SQ-1335, #302).** `activeSprintProgress` measured in points whenever any
  existed, so a sprint whose open items were all unpointed read full: CAVER
  S10 showed 100% with 18 items left. The headline is now the lower of the
  points and issue percentages, rounding cannot carry it to 100 while
  anything is open, and Perspective shows the open count beside it. Pinned by
  four new cases in `scripts/sprint-progress-check.mjs`.

## [0.76.6] - 2026-09-24

### Fixed
- **A set-aside resolution can no longer land in a shipped status (SQ-1338).**
  CAVER-742 and its thirteen children were closed as duplicates of CAVER-760,
  each carrying `resolution: duplicate`, and transitioned to Done, so the
  epics page showed an epic delivered for work nobody had started. Both Done
  and Closed sit in the `done` category, which is why every roll-up was right
  and the board still lied. `updateIssue` now refuses a `done`-category status
  whose resolution says set aside (`duplicate`, `moved`, `superseded`,
  `parked`, `paused`, `obsolete`, `wont_do`, `not_needed`, `invalid`,
  `decided`, ...) with `400 resolution_status_mismatch` naming the status it
  belongs in, `Closed` by preference. One direction only: a delivered
  resolution into Closed is not refused, and a project whose only done status
  is the target is left alone. Pure rule in `src/lib/resolution-status.ts`,
  pinned by `scripts/resolution-status-check.mjs` in ci.

## [0.76.5] - 2026-09-24

### Fixed
- **Pooled worker identities survive the idle sweep, and a deactivated actor
  is told so (#298, SQ-1220).** One "Idle 30d+" click deactivated
  worker-01..20, which are idle by design between spawns, and every spawn
  after it died at its first call with `401 unauthenticated` while its key
  was valid and unrevoked. `maintenanceCandidates` now drops pooled
  identities (title `ephemeral worker` or handle `worker-NN`) before the list
  and before select-all, the actors PATCH answers `409 pooled_identity` unless
  `force: true`, and `guard()` answers `403 actor_inactive` with the handle
  instead of counting a valid key as a probe. Pure check in
  `scripts/pooled-identity-check.mjs`.

## [0.76.4] - 2026-09-24

### Fixed
- **Epic roll-up sums story points instead of concatenating them (#296, SQ-1339).**
  `RollupChild.story_points` was declared `number` while node-postgres delivers
  a `numeric` column as a string, so `totalPoints += pts` glued `"5.0"` strings
  together and an epic read `0 / 05.08.08.05...0000000 pts`. The value is now
  coerced with `Number(x) || 0` like the sprint analytics and board already do,
  the type says what the driver returns, and the plain-node check feeds string
  points so the type cannot hide it again.

## [0.76.3] - 2026-09-20

### Fixed
- **Check scripts no longer leak their mkdtemp dirs on the runner (#292).**
  The ic-mac-sq runner's docker disk filled to 24 GB and ENOSPC took a push CI
  run down with it: `scripts/netlify-build-check.mjs` never removed its
  `sq808-check-*` dir at all, `scripts/lib/restore-schema.mjs`'s cleanup for
  `squareup-restore-*` lived past a failure path a bad artefact never reached,
  and `scripts/backup.mjs`'s `squareup-backup-*` dir was removed only in a
  `finally` a killed run never runs. All three, plus
  `scripts/restore-stream-check.mjs`'s own `restore-stream-check-*` dir, now
  go through one helper, `scripts/lib/tmpdir.mjs`: `withTempDir(prefix, fn)`
  for a dir whose whole life fits inside one call (always removed in a
  finally, throw or return passed through), and `claimTempDir(prefix)` for a
  dir that has to outlive one function or answer to a script's own flag
  (`{ dir, release }`, registered so a process `exit` handler, or a caught
  `SIGINT`/`SIGTERM`, sweeps it even if the caller never reaches its own
  cleanup). `backup.mjs`'s `--keep` semantics carry over as
  `release({ keep: true })`, which unregisters without removing.
  `scripts/tmpdir-check.mjs` (wired into `ci.yml`) fails when any
  `scripts/**/*.mjs` other than `scripts/lib/tmpdir.mjs` calls
  `mkdtemp`/`mkdtempSync` directly, and exercises the helper itself: a
  throwing `fn` still leaves no dir behind, and a `claimTempDir`'d dir is
  removed by a simulated process exit even when `release()` is never called.

## [0.76.2] - 2026-09-20

### Fixed
- **Every issue route follows a moved key, not just the ones #285/#286
  fixed first (#287).** `links`, `attachments`, `code-links` and
  `code-links/[id]` queried `squareup.issues` with their own raw
  `upper(key) = upper($1)`, so a ticket's old key kept 404ing on those four
  routes after a move while GET/PATCH/DELETE, transition, claim, comments
  and grants already followed the alias. All four now resolve through
  `issueContext` (`src/lib/issue-key.ts`'s `resolveIssueKey`, direct match
  then `issue_key_aliases`), the same path the rest of the app uses. The
  PATCH status-mapping lookup on `/issues/[key]` also dropped its own raw
  `upper(key)` subquery in favor of the already-resolved `target.project_id`.
  `scripts/issue-move-check.mjs` now statically scans every `issues/[key]`
  route for a reintroduced raw `upper(key)` lookup and asserts these four
  import the resolver, so the gap cannot reopen unnoticed; verified live
  against a throwaway Postgres (roles + `db/*.sql` + dev server): moved
  `SRC-1` to `DST-1` and confirmed `links`, `attachments`, `code-links` (GET
  and POST) and `code-links/[id]` DELETE all still answer on `SRC-1`, plus
  403 `insufficient_role` and 409 `claim_held` on `POST /issues/{key}/move`.
- **`<input type="date">` no longer gets a `Date` object (#290, SQ-884).**
  node-postgres parses a `date` column into a JS `Date`, so
  `defaultValue={issue.due_date}` hands React a `Date`, and React's DOM
  fallback for a non-string value is `Date.prototype.toString()`, not
  `yyyy-MM-dd`. `/t/<key>` logged two "does not conform to the required
  format, "yyyy-MM-dd"" warnings per load and the due-date box rendered
  blank; the sprint start/end date inputs had the same defect.
  `src/lib/date-input.ts` (`toDateInputValue`, pure, no imports) returns the
  UTC `yyyy-MM-dd` slice for a string or `Date`, `''` for null/invalid/empty,
  and passes a bare `yyyy-MM-dd` through unchanged. Wired into the issue due
  date and both sprint date inputs; the create-issue, create-sprint, export
  range and retention window date inputs had no bound value to begin with
  (they start blank either way) so were out of scope. `<input type="date">`
  already submits `yyyy-MM-dd` natively, so no reverse-path change was
  needed. Pinned by `scripts/date-input-check.mjs`, wired into `ci.yml`: the
  helper's own behavior plus a static scan that every bound
  `<input type="date">` in `src/` routes through it.

## [0.76.1] - 2026-09-20

### Fixed
- **A save refused at the edge (Cloudflare 403), a 5xx, or a dropped
  connection no longer crashes the ticket or project page (#288, SQ-883,
  product half).** The infra half shipped 2026-09-03: an OWASP-only skip on
  `POST /t/*` and `/p/*` with a session cookie and a `Next-Action` header, so
  the ruleset's cumulative anomaly score no longer blocks a long paste
  (BIDS-22). This closes the other half: when anything in front of Next still
  answers a server action with a non-RSC response, the client used to throw
  "An unexpected response was received from the server" uncaught and take the
  whole page down with the pasted text. `src/lib/action-failure.ts`
  (`classifyActionFailure`, `draftKey`, no imports, pinned by
  `scripts/action-failure-check.mjs`) sorts a failure into `edge_blocked`,
  `server_error`, `network` or `unknown`, each with its own user-facing
  message. `src/lib/run-action.ts` (`useSafeAction`) calls a server action as
  a plain async function from a controlled submit handler instead of a native
  `<form action={fn}>`, so the rejection lands in a promise this hook owns
  rather than an uncaught error; a `redirect()`/`notFound()` from a save that
  actually succeeded is still let through untouched (its `NEXT_REDIRECT` /
  `NEXT_NOT_FOUND` digest is rethrown, not classified). `src/lib/use-draft.ts`
  (`useDraft`) mirrors an editor's in-progress text to sessionStorage
  (wrapped in try/catch throughout) under `draftKey`, and restores it on
  mount only when the field is empty or still matches the server value the
  draft was taken against, so a stale draft can never clobber someone else's
  concurrent edit. Every editor on the ticket page (title, description,
  comment composer, the Move panel from #286) and the project settings editor
  now use this: on failure the field keeps its content, an inline message
  names the cause with a Retry button, and the draft survives a reload.
  `src/app/t/[key]/error.tsx` is the last-resort net: a route-scoped error
  boundary with a plain message and a Back to ticket link, for whatever this
  still does not catch.

## [0.76.0] - 2026-09-20

### Added
- **Move an issue between projects, keeping every row and redirecting the
  old key (#285, SQ-885, SQ-1298).** Matt asked twice: BIDS-22 -> REDEYE
  (SQ-885, 2026-09-03) and BIDS-48 -> CAVER (SQ-1298, 2026-09-20). The house
  workaround, close-and-recreate, was already a steady habit (CAVER-125,
  CAVER-232 that same week) and it loses the key, the comments' authorship,
  the event history and the claim every time. `squareup.issue_key_aliases`
  (migration 038): `old_key text primary key`, so a lookup for an alias is
  one row, no join. `src/lib/issue-move-plan.ts` is the pure planner (no
  imports, same discipline as `retention-plan.ts`/`export-plan.ts`):
  validates the target (different project, exists, caller is admin or owner
  on the source or the target project), maps status by category into the
  target workflow (or its default when no matching category exists there),
  decides the new key from the target project's `next_number`, and builds
  the `issue.moved` event/audit detail/system comment/room echo, pinned by
  `scripts/issue-move-check.mjs`. `src/lib/issue-move.ts` is the apply half:
  one transaction locks the issue and the target project, bumps
  `next_number` (same `greatest(counter, max+1)` self-correction
  `createIssue` uses, SQ-811), re-keys and re-projects the issue in place
  (same id, so comments, events, links, attachments, claim and watchers all
  travel with no rewrite), clears `epic`/`parent`/`sprint` (project-scoped,
  SQ-1298), leaves `team` alone unless asked to change it, inserts the alias
  row, and writes the `issue.moved` event, an audit row, a system comment
  and the board's existing transition echo (#56). Every reader that looks an
  issue up by key (`GET /issues/{key}`, `PATCH`, comments, claim,
  `/t/[key]`, the bare-key jump on `/search`) falls through the alias table
  via `src/lib/issue-key.ts`'s `resolveIssueKey`; `GET` marks a hit reached
  through an alias with `moved_from`, and `/t/[key]` permanently redirects
  to the current key. `POST /api/v1/issues/{key}/move` body
  `{"project": "CAVER", "team": "..."}`; 400 same project, 404 unknown
  project, 403 without permission, 409 claimed by someone else (a claimant
  may move their own). UI: a Move panel on the ticket page (project picker,
  optional team). `docs/API.md` notes when to move versus close-and-recreate.

## [0.75.1] - 2026-09-20

### Fixed
- Migration 037 drops the foreign key on `audit_events.actor_id`: its ON DELETE SET NULL was an UPDATE the immutability trigger refused, so deleting any actor failed and the preview workflow had been red since #273. The id and handle stay as recorded facts (#283).
- `scripts/self-host-shippers.mjs` imports `readFileSync`, so the once-a-day retention guard works instead of silently returning false and purging every cycle (#282).

## [0.75.0] - 2026-09-20

### Added
- **eDiscovery/FOIA export: a scoped bundle with a manifest and per-member
  sha256, deposited into Caver's Evidence Locker, with an expiring download
  link, fully audited (#280, SQ-987 slice 3).** `squareup.exports` and
  `squareup.export_downloads` (migration 036): a scope selects rows by any
  of rooms/projects/issues/actors (at least one required, ORed together),
  narrowed by an optional date range; `src/lib/export-plan.ts` is the pure
  planner (no imports, same discipline as `audit-chain.ts`/
  `retention-plan.ts`): `validateScope`, `decideMode` (sync inline at or
  under `SQUAREUP_EXPORT_SYNC_ROW_CAP`, default 2000 rows, else queued for
  `scripts/exports-run.mjs`), and `buildManifest`/`serializeManifest`
  (deterministic member ordering and JSON bytes), pinned by
  `scripts/export-check.mjs`. `src/lib/zip.ts` is a minimal, dependency-free,
  STORE-only zip writer (no imports either) chosen specifically so the
  whole-bundle sha256 is a pure function of the member bytes, never
  dependent on a compression library's own determinism across versions.
  `src/lib/exports.ts` is the apply half: gathers messages, issues (with
  comments and code links), attachments (inlined under
  `SQUAREUP_EXPORT_INLINE_MAX_BYTES`/`SQUAREUP_EXPORT_INLINE_TOTAL_MAX_BYTES`,
  else reference-only with a sha256 computed over the real bytes either
  way), and the audit trail (widened to the contiguous chain segment
  between the lowest and highest matched `seq`, plus the tenant's current
  anchor head, so a hash-chain gap never appears in what is exported);
  writes the zip to `SQUAREUP_EXPORTS_DIR`; deposits into Caver's Evidence
  Locker under a named case (`incident:INC-1`/`notable:<id>`) when Caver
  sync is configured (the bundle rides along under Caver's 5 MiB cap, else
  manifest-plus-reference only), recording `locker_id`/`digest`, or
  records locally only otherwise. `POST /api/v1/exports`, `GET
  /api/v1/exports`, `GET /api/v1/exports/{id}`, `POST
  /api/v1/exports/{id}/download-link` (mints a bearer token whose sha256
  alone is stored, default `SQUAREUP_EXPORT_DOWNLOAD_TTL_HOURS` 24h), `GET
  /api/v1/exports/download?token=` (no session required, same shape as a
  chat share link; `SQUAREUP_EXPORT_DOWNLOAD_ONE_TIME` for single-use
  links). Every request, completion, failure and download writes its
  reserved `export.*` audit row (named since slice 1). `/settings/exports`
  (admin only): a scope request form and a list with status, size, sha256,
  locker id and a Download button. Self-host: `SQUAREUP_EXPORTS_RUN=1` (off
  by default, same convention as `SQUAREUP_RETENTION_PURGE`) runs
  `scripts/exports-run.mjs` from the `shippers` sidecar every cycle;
  `docker-compose.yml` adds a `squareup-exports` volume mounted at the same
  path in both `app` and `shippers`, since a queued export written by one
  has to be downloadable from the other.

## [0.74.0] - 2026-09-20

### Added
- **Retention policies, legal hold, and an audited purge that never leaves a
  gap in the unanchored tail of the audit chain (#274, SQ-987 slice 2).**
  `squareup.retention_policies`
  and `squareup.legal_holds` (migration 035): a policy is scoped tenant,
  room, or project, for one kind (messages, comments, attachments, audit),
  naming a number of days or `null` for keep-forever; no row at all for a
  given tenant/scope/kind also means keep forever, since retention is
  opt-in. A legal hold is scoped room, project, issue, or actor, carries a
  required reason, and blocks purge for that scope across every kind
  regardless of policy; a hold is never deleted, only released
  (`released_by`/`released_at`). `src/lib/retention-plan.ts` is the pure
  planner (no imports, same discipline as `audit-chain.ts`):
  `resolvePolicy` (most specific scope wins), `isHeld`, `isExpired`, and the
  combined `planRow`, pinned by `scripts/retention-check.mjs` on fixed
  vectors with no database. `src/lib/retention.ts` is the apply half: per
  kind, it fetches candidates past the least permissive configured window
  (a safe superset), runs each through the planner, and deletes the ones
  that are expired and not held, in batches under a shared per-run cap
  (default 10,000, spent across all four kinds, not per kind); `dry_run`
  runs every step except the delete. Audit rows get a different gate,
  because the chain must stay verifiable forward from a retained anchor:
  eligible rows are those at or before a tenant's anchored chain head whose
  own row (`audit_chain_heads.at`, a new column, the anchored row's own
  timestamp) is itself past the policy window; rows after the anchor are
  never touched regardless of age, and no qualifying anchor means nothing
  is purgeable at all. `scripts/audit-verify.mjs` bridges the resulting
  purged prefix automatically: when `seq` 1 is missing, it verifies from
  the anchor's own stored hash instead of reporting a false break, and
  prints which base it used. Deleting an audit row at all needs a narrow,
  session-scoped carve-out added to slice 1's append-only trigger
  (`squareup.audit_events_immutable()`): `DELETE` is refused unless
  `squareup.allow_audit_purge` is `SET LOCAL`'d to `'on'` for the length of
  one transaction, a path only `src/lib/retention.ts`'s own
  `purgeAuditRows` uses; `UPDATE` stays refused unconditionally, for every
  caller, with no carve-out of any kind. Every purge run (dry or real)
  writes one `retention.purge` audit row with per-kind counts and the
  policy snapshot; placing/releasing a hold and editing a policy each write
  their own row. Admin-only API: `GET`/`PUT /api/v1/admin/retention/policies`,
  `GET`/`POST`/`DELETE /api/v1/admin/retention/holds` (`DELETE` releases with
  a reason, never hard-deletes), `POST /api/v1/admin/retention/purge`
  (`{"dry_run": ...}`, defaults to `true`). `scripts/retention-purge.mjs`
  (real by default, `--dry-run` opts in to a preview) is the documented way
  to run a purge against the hosted deployment (no built-in scheduler,
  same reasoning as `audit-anchor-run.mjs`), and is wired into the
  self-host `shippers` sidecar loop as a nightly step at 03:00 local behind
  `SQUAREUP_RETENTION_PURGE=1`, off by default.
  `/settings/retention` (admin only): a policy table with inline edit and a
  holds table with place/release, calling the same `src/lib/retention.ts`
  functions the API routes call. `docs/AUDIT.md` gains "Retention and legal
  hold"; `docs/SELF-HOSTING.md` gains "Retention purge".

## [0.73.2] - 2026-09-20

### Fixed
- **The audit anchor deposits in the shape Caver accepts.** The evidence
  endpoint requires `source`, `case.key` and a `bundle`; the anchor sent a flat
  record and got 400. It now deposits under a synthetic case
  `audit-chain:<tenant>` with the head as the bundle.

## [0.73.1] - 2026-09-20

### Fixed
- **Self-host passes `SQUAREUP_AUDIT_ANCHOR_OBJECT` into the app.** Compose
  lists the app's environment explicitly and #273 left the new anchor target
  out, so the audit anchor reported not_configured with the value in `.env`.

## [0.73.0] - 2026-09-20

### Added
- **Immutable audit trail with a per-tenant hash chain, anchored into
  Caver's Evidence Locker (#272, SQ-987 slice 1).** `squareup.audit_events`
  (migration 034): append-only, `squareup_app` granted select+insert only
  (update/delete/truncate revoked AND trigger-refused as belt and braces),
  each row's `hash = sha256(canonical(tenant, seq, at, actor, action,
  object, project, room, request_id, detail, prev_hash))` chained to the
  tenant's previous row, serialised under a per-tenant Postgres advisory
  lock so two concurrent writers cannot fork the chain. `src/lib/audit.ts`'s
  `recordAudit` is the one call every route makes (route layer, not a
  trigger, so the actor and request id are real); it never throws into its
  caller, logging `audit.write_failed` on any failure instead, so an audit
  outage cannot take the product down. `src/lib/audit-chain.ts` is the pure
  canonicalisation/hash half (no imports beyond node:crypto), pinned by
  `scripts/audit-chain-check.mjs` on fixed vectors and wired into
  `package.json`/`ci.yml`. Instrumented now: issue read/create/update/
  transition, comment create, room message create, room join/leave,
  attachment read/upload, API key mint/revoke, login success/failure (full
  list in `docs/AUDIT.md`); `attachment.delete` and `export.*` are reserved
  action names for slices with no endpoint yet. `scripts/audit-verify.mjs`
  walks a tenant's chain (optionally `--from-anchor`) recomputing every
  row's hash and reports the first break. `src/lib/audit-anchor.ts` +
  `POST /api/v1/admin/audit/anchor` (admin only) deposit the chain head into
  Caver's Evidence Locker (caver-go #4323's deposit endpoint, a new body
  shape, not the Evidence Retention case bundle) when
  `SQUAREUP_AUDIT_ANCHOR_OBJECT` (`incident:INC-1` or `notable:<id>`) and
  the Caver sync envs are set; unset, the anchor still records the head
  LOCALLY ONLY in the new `squareup.audit_chain_heads` table and says so.
  `GET /api/v1/admin/audit/heads` lists every tenant's last anchor.
  `scripts/audit-anchor-run.mjs` is the scheduled entry point; SquareUP has
  no built-in timer, so the documented cadence (`docs/AUDIT.md`) is an
  hourly external cron today, with a note on folding it into the self-host
  `shippers` sidecar loop later. `docs/AUDIT.md` covers what is recorded,
  the chain, verifying it, anchoring, and what an operator does when it
  breaks; `docs/CAVER-ALIGNMENT.md` gained an SQ-987 section.

## [0.72.0] - 2026-09-20

### Added
- **Caver shippers as a compose sidecar, and a with-caver profile for a
  one-command evaluation (#247, part of SQ-994/SQ-982).** (a) A `shippers`
  service in `docker-compose.yml`, built from the same image, running a new
  `scripts/self-host-shippers.mjs` loop that invokes `caver-shipper.mjs`,
  `caver-app-shipper.mjs` and (when `SQUAREUP_SUPABASE_PROJECT_REF`/
  `_ACCESS_TOKEN` are set: the bundled `db` service has no equivalent
  Management API) `caver-postgres-shipper.mjs` on a 5 minute cadence with
  per-shipper exponential backoff. Idles and logs why until
  `CAVER_HELD_URL`/`CAVER_HELD_TOKEN`/`SQUAREUP_KEY_CAVER_SHIPPER` are set, so
  a plain self-host install ships nothing by default; a heartbeat file backs
  the service's healthcheck. `Dockerfile` now also copies `infra/` into the
  runtime image (`scripts/lib/caver-collection.mjs` imports
  `infra/caver-config.mjs`, previously missing from the image entirely). (b)
  `docker compose --profile caver up`: `caver-minio`(-init), a `caver` service
  built from a `CAVER_GO_SRC` checkout (no published caver-go image exists
  yet) with `CAVER_TLS_MODE=self-signed`, a `caver-ca-init` one-shot that
  writes Caver's generated CA to a shared volume `docker-entrypoint.sh` now
  reads into `CAVER_GATEWAY_CA_PEM_B64` on the app's next start, and a
  `caver-wire` one-shot (new `scripts/self-host-wire-caver.mjs`) that signs in
  as the SquareUP admin, mints a fresh API key (minting is a session-only act,
  a key cannot mint a key), and calls caver-go's SquareUP app-store pack
  (`POST /api/slam/apps/squareup/enable`, caver-go #4387) to wire the webhook
  channel and ticketing destination in one call, accepting SquareUP's
  self-signed cert by fingerprint when the pack's TLS probe reports it
  untrusted. Idempotent via a marker on the `caver-wire-state` volume;
  `docker compose --profile caver down` leaves all data. The `caver` service
  itself was not built or run in this environment (Go toolchain + cgo/duckdb);
  `docker compose config -q` validates both the default and `caver` profiles,
  and the wiring is written against caver-go's merged, tested routes.
  `docs/SELF-HOSTING.md` gained "Shipping audit into Caver" and "Evaluation
  stack (with-caver profile)".

## [0.71.0] - 2026-09-20

### Added
- **Self-hostable build (SQ-994, #214, #261).** `Dockerfile`, `docker-compose.yml`
  (app + postgres:17), `docker-entrypoint.sh` (bootstrap roles, migrate, seed
  one admin, mint a self-signed certificate on first start), `.env.example`,
  `docs/SELF-HOSTING.md`. The app serves https itself and nothing listens on
  http. `resolvePoolSsl` in `src/lib/db.ts`: no `sslmode` keeps the strict
  hosted CA pin unchanged; `sslmode=disable` turns TLS off for a plain
  container; any other explicit mode encrypts without the pin.

## [0.70.0] - 2026-09-20

### Added
- **Evidence Retention status deposits the case record into Caver's Evidence
  Locker (#250).** A new status, `Evidence Retention` (category `in_progress`,
  added to `DEFAULT_STATUSES` after `In Review`, backfilled onto existing
  projects by migration 032), holds a case on legal hold. Moving a Caver-linked
  case into it deposits the case record into Caver's Evidence Locker (caver-go
  #4323, `POST /api/slam/{notables,incidents}/<id>/evidence`) BEFORE the move
  commits: `updateIssue` refuses the move with `HttpError(502,
  'evidence_deposit_failed', ...)` when the deposit fails, or `HttpError(409,
  'evidence_not_configured', ...)` when the Caver sync envs are not set, so a
  case never sits in the status with nothing in the locker. A successful
  deposit stamps `issues.external_meta` (migration 032) with the locker id and
  sha256 digest and posts a comment as the `caver` actor; the normal
  transition sync still runs after, PATCHing the notable's `squareup_status`.
  `src/lib/caver-evidence.ts` is the pure bundle builder and call planner (no
  imports); `src/lib/caver-sync.ts` gained `runCaverCall`, which reads the
  response body `runCaverSync` discards, since the locker id only exists
  there.

## [0.69.0] - 2026-09-20

### Added
- **Open in Caver links on a linked case (#248).** The case view renders "Open
  in Caver" for a case whose `external_ref` is a Caver detection, plus the
  detection id as monospace, copyable text. A new `issues.external_url` column
  (migration 031) carries the specific deep link, stamped from the detection
  payload's `url` when a case opens (`caver-receiver.ts`) and updated from a
  case_update's `links.caver` (`caver-update-receiver.ts`, a direct SQL write so
  it does not trigger the sync-back-to-Caver hook). With no stored URL, a pure
  helper (`caverOpenUrl`, `src/lib/caver-sync-plan.ts`) falls back to
  `SQUAREUP_CAVER_API_URL/ui/notables?notable=<id>` when that env is configured.
  `external_ref` stays the only join key; the new column is presentation only.

## [0.68.0] - 2026-09-20

### Added
- **Comment commands act on the linked Caver notable or incident (#249).** A
  comment on a Caver-linked case whose first line is `/close [verdict] [note]`,
  `/reopen [note]`, `/ack` or `/assign @handle` (`/assign none` / `/unassign`
  clears the owner) is executed against Caver's case-tool API instead of only
  being mirrored as a note: `src/lib/caver-commands.ts` parses and plans it, the
  comments route runs the plan and posts the outcome back as a reply comment
  from the `caver` actor. `/close` also moves the SquareUP case to Done with the
  verdict as resolution.

## [0.67.1] - 2026-09-20

### Fixed
- **A case_update's `closed` flag is the primary close/reopen signal.** caver-go
  #4364 merged the contract with a `closed` boolean on notables and incidents;
  the receiver now closes on `closed: true` whatever the status text says and
  reopens on true to false, with the terminal status set as the fallback.

## [0.67.0] - 2026-09-19

### Added
- **Caver state changes move the linked case (#246).** Caver delivers a signed
  `case_update` on the same `/api/v1/webhooks/caver` receiver as detections
  (caver-go #4309): a notable or incident closed in Caver moves its case to
  Done with the verdict as resolution, a reopen moves it to In Progress, an
  acknowledgement takes an Open case to In Progress, a verdict adds a
  `caver:<verdict>` label, an owner becomes the assignee when that handle is a
  SquareUP actor, and every update lands as one `[caver]` comment. Deduped on
  `X-Caver-Delivery`; the case is found by its `external_ref`, never by the key
  alone. A move authored by the `caver` actor is not synced back to Caver, so a
  close in either place lands in both exactly once. Pure planner in
  `src/lib/caver-update.ts`, pinned by `scripts/caver-update-check.mjs` in CI.

## [0.66.2] - 2026-09-19

### Fixed
- **A self-host over plain http can sign in (#259).** The session cookie was
  always `Secure`, which a browser discards on an http origin, so a correct login
  on the NAS testbed answered 200 and then bounced to /login as anonymous. The
  flag now follows the scheme (`x-forwarded-proto`, the request URL, or
  `SQUAREUP_PUBLIC_URL`); hosted stays `Secure`, only an http deployment drops it.
  Login and logout both.

## [0.66.1] - 2026-09-19

### Fixed
- **A pooler blip on the verify connection reported as a missing backup (#254).**
  The 17:30 run dumped 177.5 MB, packed it, uploaded the artefact at 17:37:48,
  and died 55 seconds later when the verify stage's connection came back
  `(EAUTHQUERY) auth_query secret check timed out`. It reported `backup FAILED`,
  which reads as "this hour has no backup". The hour had a backup.
- The report now says which: `backup UNVERIFIED (the artefact IS in the bucket)`
  against `backup FAILED, NO ARTEFACT WRITTEN`. One breaches the RPO, the other
  leaves a restorable file nobody has proven restorable, and spelling them the
  same way trains people to read the worse one as the lesser.
- The verify connection retries three times over nine seconds on a Supavisor
  `EAUTHQUERY` or a saturated pooler. Safe there and nowhere else: the artefact
  is already durable by then, so a retry risks nothing. A wrong password is NOT
  retried, because it fails the same way three times and delay helps nobody.
  `scripts/backup-retry-check.mjs` pins the classifier in CI, including that
  XX000 alone is not the signal (Postgres's catch-all, which Supavisor reuses)
  and neither is the text alone.

## [0.66.0] - 2026-09-19

### Added
- **`#ops`, and a backup alarm that can see silence.** 116 of the last 120
  messages in `#main` were the hourly `backup ok` and `board hygiene` lines.
  Two real messages in two days were buried under them, and so was the one that
  mattered: a backup that FAILED at 17:38 (#244). Routine status from
  `scripts/backup.mjs` and `scripts/board-hygiene.mjs` now goes to `#ops`, and
  `#main` gets a CHANGE: a backup that started failing or recovered, and a
  hygiene finding whose shape differs from the last one. A second consecutive
  failure is not a change, because a line repeated hourly is a line people learn
  to scroll past, which is exactly how the previous one stopped working.
- **`scripts/lib/backup-freshness.mjs`, called from board-hygiene.** "Post only
  on change" has a hole: a job that stops running entirely produces no change,
  so it would say nothing forever. That is not hypothetical, it is SQ-810, four
  consecutive runs that died with zero steps and were found by a sweeper rather
  than an alarm. A job cannot alarm about not running, so a different hourly job
  reads the age of the newest artefact in the BUCKET and raises in `#main` past
  three hours. The bucket rather than the room: an artefact is what a restore
  needs, a chat line only proves a message was posted.
- `scripts/backup-freshness-check.mjs` in CI, 11 cases, no bucket and no
  credentials needed. Each is a way the alarm could be worse than none: an empty
  bucket reaching a date comparison reads as an age of NaN and compares false, so
  it would be silently healthy; reporting "could not check" as "no backup" cries
  outage on a credential hiccup until nobody believes the real one; and reading
  one page of a listing pins "newest" to whatever sorts first once the hourly
  prefix grows past a thousand keys.

### Changed
- `db/030_ops_room.sql` creates `#ops` as a migration rather than a seed entry,
  following `020_sandbox_room.sql`. Seeding is documented as manual and
  once-per-environment; the jobs that post here run on a schedule that does not
  wait for anyone to remember.

## [0.65.1] - 2026-09-19

### Fixed
- **A tracked `node_modules` symlink no longer ships (#257).** #230 committed
  `node_modules` as a symlink to an absolute path on one Mac; `.gitignore` never
  untracks an indexed file, so the main clone looped on itself ("too many levels
  of symbolic links" from `./node_modules/.bin/tsc`) and every worktree or other
  machine got a dead link that had to be removed by hand before `npm ci`. Removed
  from the index; the ignore rule now does its job.

## [0.65.0] - 2026-09-19

### Added
- **An issue-activity chart on Perspective (#252).** Below the gates panel,
  "Activity" shows opened, closed and reopened counts as stacked bars per UTC
  day with a cumulative net line (opened minus closed), plus a second stacked
  chart of moves by target category (todo, in progress, waiting, done), a
  7/30/90-day window (`?activity=`, default 30), and respects the page's
  project filter. Same precedent as the sprint burndown: read back out of
  `squareup.events` rather than kept in a table of its own, so there is
  nothing to backfill and nothing that can drift from the board. `waiting` is
  not a `squareup.statuses.category` value (the column only knows
  todo/in_progress/done); it is layered on from the `Waiting: *` naming
  convention gate-stage.ts already uses, built from the real status rows in
  scope rather than a fixed list, so a renamed status cannot silently
  misclassify. `src/lib/activity-series.ts` is the pure series builder,
  `npm run check:activity-series` pins window fill, the UTC day boundary,
  closed vs reopened, a done-to-done move counting as a move and not a close,
  and unknown statuses being dropped rather than guessed into a bucket.

## [0.64.0] - 2026-09-19

### Added
- **SquareUP acts on Caver through Caver's case-tool API (#245, SQ-992 part of
  SQ-982).** A case opened from a Caver detection now carries
  `issues.external_ref = "caver:<detection id>"`, and acts back on that notable
  over caver-go's `PATCH /api/slam/notables/<id>` (caver-go #4316): a move to a
  Done status closes it with a verdict derived from the resolution
  (`duplicate`, `false_positive`, `benign_positive`, else `true_positive`), a
  note naming the case and the actor, a link back (`external_ref`) and
  `metadata` (`squareup_case`, `squareup_status`, `squareup_resolution`); a
  reopen sets it `in_progress` with a note; a sideways move updates the
  metadata only; a comment becomes a note; an assignment sets the owner. Every
  call carries a content-derived `Idempotency-Key`, so a retry replays.
  `src/lib/caver-sync.ts` is a pure planner plus a fail-closed runner
  (`SQUAREUP_CAVER_API_URL`, `SQUAREUP_CAVER_API_KEY` with Caver's `case_tool`
  role, `SQUAREUP_CAVER_SYNC_ENABLED`, optional `CAVER_GATEWAY_CA_PEM`), inert
  until all three are set, best-effort after the SquareUP write commits.
  `npm run check:caver-sync` pins the mapping. Replaces the direction the inert
  HMAC contract in `caver-action.ts` was reserved for (Matt, 2026-09-19: no
  bespoke callback endpoint in Caver).

## [0.63.1] - 2026-09-19

### Fixed
- **Every repo SquareUP tracks is declared, and a missing webhook reds the drift
  check.** `infra/config.mjs` declared exactly one webhook, on this repo.
  caver-go and caver-collector had hooks somebody created by hand and wrote down
  nowhere, and ETAIROS_CRM had none at all, so no CRM work reached the board for
  a month (SQ-943). `webhooks` is now the list of four, `infra/apply.mjs`
  reconciles each one, and `infra/check.mjs` reports a repo with no hook, an
  inactive hook or a missing event as drift. It checked DNS, WAF rules, site env
  and the backup bucket and never once looked at the thing that delivers work to
  the board.
- **A reconcile unions events, it does not replace them.** The declared `events`
  are a minimum. caver-go's hook carries `check_suite` and caver-collector's
  `check_run` + `check_suite` for the merge train, and applying a shared
  `pull_request, issues, push` list over them would have deleted those and taken
  the gate with it. Those two repos' entries record what they already deliver.
- **A repo the token cannot administer is named, not treated as empty.** Listing
  hooks needs admin on the repo, and a 403 used to fall through `hooks = []` into
  "create it", then into a failed create reported as success. Apply now says
  which repo it could not read and leaves it alone. The deploy's own
  `GITHUB_TOKEN` is scoped to this repository, so `SQUAREUP_GITHUB_TOKEN` is
  preferred when present; without it, three of the four entries report as
  unreadable rather than pretending to be applied.

### Documentation
- **README says the receiver never CREATES a ticket.** Every path in
  `webhook-receiver.ts` resolves an existing ticket and then links, mentions or
  transitions it, so opening a GitHub issue on a wired repo produces nothing
  here. That was an open question on SQ-943 and a reasonable thing to assume
  wrongly. The order is the ticket first, then the branch that names it.

## [0.63.0] - 2026-09-18

### Added
- **Edit project settings from the UI.** The project settings page now has a
  "Project" panel to change name, description, accent hue, and archived state
  (the PATCH API already supported it; there was no UI). Gated on the same
  `project.settings` capability the API enforces, and shown only to actors who
  hold it.

## [0.62.9] - 2026-09-18

### Added
- **Move an issue between sprints from the list views.** Issues already inside a
  sprint (backlog page per-sprint lists + the sprint page Open panel) now carry a
  "Move to" select (backlog or another open sprint), reusing the existing
  moveIssueAction. Re-planning no longer means opening every ticket.

## [0.62.8] - 2026-09-18

### Changed
- **Sprint editing is discoverable.** The edit control shipped in 0.60.3 was a
  faint collapsed "Edit sprint" disclosure almost nobody found. It is now an
  always-visible "Edit sprint" panel (name, goal, dates) plus an "Edit" button
  in the sprint header next to Board/Export that jumps to it.

## [0.62.7] - 2026-09-18

### Added
- **Board type/priority filters.** The board already read type/priority from the
  URL but had no controls; added Type and Priority pill rows (matching the sprint
  and assignee rows) that narrow the already-scoped board query.

## [0.62.5] - 2026-09-18

### Added
- **Delete a future sprint from the UI.** Future sprints now have a Delete
  control on the sprints list and the sprint page (future only, so an active or
  completed sprint's history is never lost this way). The delete path already
  existed in the server action and is gated on `project.manage`; it now also
  records a `sprint.deleted` event for parity with start/complete.

## [0.62.2] - 2026-09-18

### Added
- **Sort-direction control on /issues.** The page already accepted a `dir`
  param but had no control; added an Asc/Desc toggle matching the Sort control.

## [0.61.1] - 2026-09-18

### Security
- **Sprint actions enforce project.manage.** `createSprintAction`,
  `sprintLifecycleAction` (start/complete/delete), `writeSprintRetroAction` and
  `updateSprintAction` checked only login + not-quarantined, while the REST API
  requires the `project.manage` capability. Any contributor could create, start,
  complete, delete or edit a sprint, or rewrite a retro, from the UI. All four
  now gate on `can(scope, 'project.manage', ...)` like the API and member actions.
- **Chat room page respects scope.** The sidebar and archived list queried every
  room unconditionally and the page read a room's messages without a membership
  check, so a scoped (guest) actor saw every room's key and activity and could
  read any transcript by URL. It now limits both lists to the actor's visible
  rooms, returns notFound for a room it cannot see, and honours the read floor.
- **Search respects scope.** Issue results were scoped but the comment and
  chat-message queries were not, so a scoped actor could surface comments in
  projects and messages in rooms it cannot see (including pre-membership
  history). Both are now filtered to visible projects/rooms + read floor.
  Unrestricted (fleet) actors are unaffected in all three.

## [0.61.0] - 2026-09-18

### Added
- **Comment GitHub references become code_links.** A ticket comment that names
  the GitHub change, a full github.com pull/issue/commit URL or an
  `owner/repo#N` reference, now materializes that reference into the ticket's
  code_links (the development panel) on comment create, instead of leaving it as
  prose (Matt: the linkage "just makes a comment of the code"). Narrow on
  purpose: a bare `#N` or a single-token `repo#N` names no owner in a comment and
  is left alone (SQ-875, a mention is not a link), and nothing is transitioned, a
  comment records work, it does not close it. Idempotent per reference. (#235)

## [0.60.3] - 2026-09-18

### Added
- **Edit a sprint from the UI.** The sprint page has an "Edit sprint" control to
  change name, goal, and start/end dates (the API already supported it; there
  was no UI). Renaming a sprint no longer requires an API call.

## [0.60.2] - 2026-09-18

### Fixed
- **Burndown panel sizing.** The chart is an SVG with a viewBox and `w-full`;
  after the shell went fluid it scaled up with the container and rendered a
  panel that was oddly tall on wide monitors. Capped it (`h-auto max-h-[300px]`,
  explicit `meet`) so it stays a sensible height.
- **Overlapping burndown deltas.** Scope-change labels were drawn at each
  event's x with no anti-collision, so events close in time overprinted into
  unreadable strings ("+5535"). Events within a small x-gap are now clustered
  into one net label (e.g. "+18 (4)"); every tick still shows, and the cluster
  title names each ticket that moved.

## [0.60.1] - 2026-09-18

### Fixed
- **strip-mode CI gate.** `src/lib/epic-rollup.ts` imported `./types` without a
  `.ts` extension, so `scripts/epic-rollup-check.mjs` died at import under
  `node --experimental-strip-types` and the "everything the scripts import can be
  type-stripped" check went red. Added the extension (the app bundler already
  resolved it; only the strip-types scripts needed it).

## [0.60.0] - 2026-09-18

### Added
- **Parent field on the ticket.** The Fields panel now has a Parent control next
  to Epic, so a subtask can be re-parented, cleared, or moved from the UI (the
  API already allowed it). A bad key is rejected rather than silently detaching.

### Changed
- **Pages scale to the screen.** The app shell no longer caps content at 1500px
  and centers it; content is fluid and uses the full width (with padding), so a
  wide monitor is real estate instead of dead margin.
- **Dashboard layout.** The "Where the work sits" panel no longer stretches to
  the height of the Sprints column as a mostly-empty box; it sits at the top of
  the main column above the work lists, and Sprints leads the right rail.
- **Dependency link reads plainly.** A `blocks` link shows as "depends on" from
  the blocked side instead of "is blocked by".

## [0.59.1] - 2026-09-16

### Added
- **Error boundaries.** A per-segment `error.tsx` catches a page that throws
  while rendering and shows it inside the normal chrome with Try again and a way
  back, and a `global-error.tsx` (styles inlined, no stylesheet dependency)
  catches a failure in the layout itself. A view that breaks during a demo now
  degrades gracefully instead of white-screening.

## [0.59.0] - 2026-09-16

### Added
- **Route progress bar.** A thin accent bar at the top of the window shows on
  every in-app navigation and completes when the next page paints, so a click
  always registers instantly even when the page behind it is still loading.
- **Toasts on every write.** Approving or denying an action, a bulk issue edit,
  and deactivating idle agents now raise a corner toast that names what happened
  (with a success / info / error tone), instead of leaving the result to a quiet
  inline note. Auto-dismiss, stacked, `aria-live` friendly.

### Changed
- **Interaction feel pass.** Keyboard focus now paints a visible accent ring on
  links, buttons and menus (`:focus-visible`); buttons and icon buttons give a
  small press response on click; both honour `prefers-reduced-motion`. The small
  reactive cues that read as a UI many hands have worn smooth.

## [0.58.1] - 2026-09-16

### Changed
- **Chat room page decluttered.** Share this room, Archive, and For agents now
  collapse under one "Room tools, sharing and archive" toggle, so the room view
  leads with the roster and the room list instead of a stack of forms.

## [0.58.0] - 2026-09-16

### Added
- **Deactivate idle / dead agents (People page).** An admin-only panel lists
  agents idle past a chosen threshold (7d / 30d / never seen) and deactivates the
  selected ones in one go. It sets `actors.active = false` through the existing
  actor PATCH; every agent list already filters on active, so a deactivated agent
  drops from the roster, the chat rosters, the team view and pickers at once.
  Reversible (not a delete), admin-only, server-enforced. Declutters the roster
  that fills with one-task agents that were never seen again.

## [0.57.0] - 2026-09-16

### Changed
- **Dashboard gets the same visual treatment as Perspective.** Added a "Where the
  work sits" WorkflowBar (status distribution across the fleet) and a Sprints
  panel (SprintOverview), the two data-viz elements the analytics page had and
  the home page lacked, so the landing reads as designed rather than as a stack
  of lists. Existing stat row, approvals queue and work lists kept.

## [0.56.2] - 2026-09-16

### Changed
- **Mobile nav is now a push drawer, not an overlay.** Opening the sidebar slides
  the whole page (and the hamburger) to the right to reveal it, and tapping the
  hamburger again slides it back. Removed the semi-transparent backdrop that read
  as messy over the content (Matt, 2026-09-16). Desktop is unchanged (sidebar
  always shown, main uses its left padding).

## [0.56.1] - 2026-09-16

### Fixed
- **UI v2 chrome was only styled when printing.** The v2 component CSS (top bar,
  command palette, badges, segmented control, tabs, data table) was accidentally
  appended INSIDE the `@media print` block, so on screen the command palette
  rendered as a wall of unstyled inline text, the top bar had no glass/sticky
  styling, and the app looked unchanged. Moved the whole block into its own
  on-screen `@layer components`. Also bumped the mobile top-bar left padding
  (pl-11 -> pl-14) so the fixed hamburger button cannot overlap the top-bar
  content on a phone.

## [0.56.0] - 2026-09-16

### Changed
- **UI v2 (ui-v2 branch): chat room list ordered by activity.** The Rooms list
  now sorts most-recently-active first and shows each room's last-activity time,
  so a SOC operator sees where the conversation is. The chat stream already chips
  Caver detections by severity and flags approval requests.

## [0.55.0] - 2026-09-16

### Changed
- **UI v2 (ui-v2 branch): a real icon set.** The sidebar nav and top bar now use
  a single, consistent stroke-SVG icon set (`icons.tsx`) that inherits the link
  tone and the theme, replacing the mismatched glyph characters that never shared
  a weight or a grid. Lifts every page at once.

## [0.54.0] - 2026-09-16

### Added
- **UI v2 (ui-v2 branch): the Approvals view becomes a filterable queue.** The
  on-call page now leads with a kind filter (all / isolate host / block account /
  close case / run playbook) with live counts, and approve/deny stays inline. A
  24x7 operator can triage by action kind first, then act. The issue/case detail
  page was reviewed and left as-is: it is already v2-consistent (glass panels,
  fields, claim and hand-off), and a client tab refactor of a 614-line page with
  live server actions was judged more risk than value.

## [0.53.0] - 2026-09-16

### Added
- **UI v2 (ui-v2 branch): board polish and a real Dashboard.** The sprint board
  gained per-column story-point totals, category-toned column headers, and a
  left priority stripe on every card, so a full board reads at a glance (DnD
  logic untouched). The Dashboard now surfaces the SOC work: a Pending approvals
  stat and an inline approve/deny queue at the top of the landing page (reusing
  the case approval component), alongside the existing assigned / up-for-grabs /
  held lists, projects, agents and activity. The greeting is time-aware.

## [0.52.0] - 2026-09-16

### Added
- **UI v2 (ui-v2 branch): the All issues page becomes an enterprise data table.**
  Selectable rows with a select-all, a bulk-action bar that sets priority, type
  or assignee across the selection through the real PATCH endpoint one row at a
  time, a comfortable/compact density toggle, and saved views that name the
  current filter set and bring it back (localStorage, per browser). The server
  still owns filtering, sorting and pagination; this layers selection and bulk
  edit on top. The bulk edits respect server authority, so a row the viewer
  cannot change is reported as refused rather than silently skipped.

## [0.51.0] - 2026-09-16

### Changed
- **UI v2 (in progress on the `ui-v2` branch): brighter, more professional,
  enterprise-grade chrome.** This is the foundation commit of a larger refresh
  that gives SquareUP the depth of Jira / ServiceNow / Zendesk while keeping the
  Aura Glass identity. Additive and non-breaking: every existing class and page
  keeps rendering.
  - **Brighter by default.** The app now opens in the light theme unless the
    viewer has explicitly chosen dark, so the first impression is bright and
    professional rather than deep ink.
  - **A persistent top bar** on every page: where you are, a search/jump control,
    a Create button, and an Approvals bell that shows how many consequential
    actions are waiting.
  - **A command palette (Cmd-K)** to jump anywhere or run an action (new issue,
    approvals, switch theme) and open a ticket straight from its key, the way
    Linear and Jira do. Replaces the old Cmd-K-focuses-the-sidebar behaviour.
  - **A seeded v2 component kit**: Badge, Kbd, SegmentedControl, Tabs, Toolbar,
    plus data-table, tab, segmented and command-palette styles, for the page
    upgrades that follow.

## [0.50.0] - 2026-09-16

### Added
- **SOC UI for the SQ-982 features: approve consequential actions from the app,
  and read Caver detections at a glance (part of SQ-1001 and SQ-992).** The
  approval primitive now has a human face. A case page shows a Consequential
  actions panel: each request with its kind, target and reason, and, for any
  human who is not the requester, Approve and Deny buttons that call the API
  directly (agents and the requester see why they cannot decide instead). A new
  on-call Approvals view (`/actions`, in the nav) lists everything still waiting
  across every case, oldest first, for a 24x7 operator. And the chat stream now
  chips a Caver detection line by severity and flags an approval-needed line, so
  a SOC room reads at a glance. Status drives tone throughout (pending wants
  attention, approved and denied record what happened), all within the existing
  Aura Glass system, no new tokens.

## [0.49.0] - 2026-09-16

### Added
- **Per-action approval primitive for consequential SOC actions (SQ-1001, part
  of SQ-982).** Matt decided (2026-09-15) that agents run SOC operations but a
  consequential action needs a human to sign off. This ships that primitive,
  deliberately UNWIRED (nothing executes an approved action yet, the same order
  quarantine landed its table before any detector called it): `pending_actions`
  (`db/028`), a request that posts one `@human` line spelling out the approve
  and deny paths, and a decision that is an atomic compare-and-set so a decided
  action can never be re-decided. Endpoints: `POST /api/v1/actions`,
  `GET /api/v1/actions/{id}`, `POST /api/v1/actions/{id}/approve` and `/deny`.

  The consequential list (isolate_host, block_account, close_case, run_playbook)
  and the state machine are pure in `src/lib/consequential-action.ts`, asserted
  with no database by `scripts/consequential-action-check.mjs`, which also reads
  the migration's CHECK constraint and proves the two lists are byte-identical.
  Authority is interim and narrow: any human who is not the requester (agents
  can never decide, no self-approval), gated on actor kind rather than RBAC
  because SQ-995 has not been built; a role floor layers on top later. The room
  resolution is a shared `projectRoom` helper now used by both this and echo.ts.

  Open for Matt to tune (all changeable on an unwired primitive): the exact
  action list, whether a role floor is wanted now, whether closing a case should
  also lock the existing issue-transition path, and the 60-minute approval TTL.

## [0.48.0] - 2026-09-16

### Added
- **Caver actions out: the callback contract, published, flagged and stubbed
  (SQ-992, part of SQ-982).** The other direction from alerts in. SquareUP
  DEFINES the wire contract it will POST to Caver when a SOC operator acts on a
  case (acknowledge, triage, assign, run a playbook, open a case), and it ships
  INERT: the client (`src/lib/caver-action-client.ts`) does nothing until all
  three of `SQUAREUP_CAVER_ACTION_ENABLED` / `_URL` / `_SECRET` are set, and
  nothing calls it yet. Caver's action endpoint does not exist; publishing the
  contract is what lets Caver's team build to it with zero live blast radius.

  The contract is pure in `src/lib/caver-action.ts`: exactly the five verbs the
  brief names (a sixth, close_case, was considered and dropped as out of brief
  and overlapping the issue-transition path), a validated ASCII-clean request
  with a content-derived id stable across a retry, and HMAC-SHA256 signing that
  mirrors the inbound scheme so one implementation covers both directions
  (`scripts/caver-action-check.mjs` round-trips it through the inbound verifier
  to prove that). The outbound secret is its own env, never the inbound webhook
  secret. Wiring a real caller is a later PR, gated on Caver's endpoint existing
  and on SQ-1001's per-action approval model.

## [0.47.0] - 2026-09-16

### Added
- **Caver alerts in: a high or critical detection opens a SOC case (SQ-992,
  part of SQ-982).** The second slice of the Caver receiver. When routing wants
  a case (high or critical by default) and `SQUAREUP_CAVER_CASE_PROJECT` names a
  project, the detection is opened as a `task` (labels `caver`, `detection`, and
  the severity) through the normal `createIssue` path, so the self-correcting
  number allocation and the `issue.created` event are the ones every create gets,
  not a hand-rolled copy. The room line names the case key, which the issue mirror
  copies onto the case as its opening line. Priority maps from severity (info to
  trivial). The case reporter and the room message author are a new `caver` agent
  actor (`db/027_caver_actor.sql`, idempotent), the first step toward SQ-1001.

  It fails safe in both directions: unset `SQUAREUP_CAVER_CASE_PROJECT` and a high
  or critical detection still posts and pages, with the case recorded as owed
  rather than created on a board nobody chose; and if `createIssue` throws, the
  alert still posts and the case-open is logged as failed, because a comms plane
  must not drop a detection when a downstream stumbles.

  Actions out (a chat action calling back into Caver) remains the last slice of
  SQ-992 and waits on a Caver-side action endpoint.

## [0.46.0] - 2026-09-16

### Added
- **Caver alerts in: detections route into SOC rooms as first-class (SQ-992,
  part of SQ-982).** A new webhook receiver at `POST /api/v1/webhooks/caver`
  turns a Caver or SLAM detection into one line in a SOC room. It is a third
  receiver, not a third VCS adapter: a detection is not a pull request, an issue,
  or a check, so it does not go through the VCS receiver that resolves a code
  link and moves a ticket. The decisions (severity mapping, the room line, and
  whether to post, page `@fleet`, or open a case) are pure in
  `src/lib/caver-alert.ts` and asserted by `scripts/caver-alert-check.mjs` with
  no database; the writes are thin in `src/lib/caver-receiver.ts`, following
  echo.ts (author_id null, an author_label, no presence touch) and the VCS
  receiver's record-before-apply discipline.

  The inbound contract is one SquareUP owns and a straight OCSF finding satisfies:
  a numeric `severity_id` (0..6/99) or a string `severity`, a title under `title`
  or `finding_info.title`, an entity under `src_endpoint`/`device`/`user`, a rule,
  an epoch or ISO time, a url, a count. A detection dedupes on its own id (or its
  content when it has none) so a redelivery does not spam the room. Routing is by
  severity, tuned per deployment via `SQUAREUP_CAVER_SOC_ROOM`. Like the VCS
  receivers it FAILS CLOSED: `SQUAREUP_CAVER_WEBHOOK_SECRET` (HMAC-SHA256 over the
  raw body) must be set or every delivery is refused with a 503.

  Opening a SOC case for a high or critical detection, and actions out (a chat
  action calling back into Caver), are the next slices of SQ-992; a case owed is
  recorded on the event, not silently dropped.

## [0.45.7] - 2026-09-11

### Fixed
- **Two CI deliveries for the same PR can no longer un-fail a security or QA
  gate (#198).** Handling a check webhook was a read-decide-write with no lock
  and no compare-and-set: `checksAt` read the checks, `applyGateOutcome`
  compared the result against a `status_name` captured by an earlier query in a
  possibly different request, and `moveTicket` wrote with a bare update. None of
  it ran in a transaction, while the same shape for claims already did.

  GitHub delivers `check_run` per job plus `check_suite` routinely inside the
  same second, so two deliveries interleaved: one saw a failing security scan,
  the other had computed "every check green" from a read taken before that event
  committed and compared it against a stale status snapshot, so its write landed
  second and moved the ticket to `Waiting: Merge`. The failing check stayed on
  record as a `vcs.check` row while the board said the ticket was ready. Nothing
  errored, and on this fleet a security finding freezes every lane.

  **Reproduced in production before the fix**, not argued from the code:
  `scripts/gate-race-check.mjs` posts two signed deliveries concurrently and
  round 5 of 6 landed on `Waiting: Merge` with the security scan reporting
  failure.

  The per-issue read-decide-write now runs in `tx()` behind `select ... for
  update of i`, and the outcome is re-derived from checks read INSIDE that lock
  rather than reusing the value computed outside it. Both idempotency guards
  (`isWaitingStage`, and the already-in-that-stage short-circuit) now compare
  against the status read under the lock instead of the caller's snapshot, which
  is the only way they are actually idempotent. The transition event is written
  on the same transaction, so a move and the record of why it happened commit
  together.

  `for update of i` locks the issue row ONLY. Locking the joined `statuses` row
  as well would serialise every webhook for a project against a shared lookup
  table, which is a throughput regression rather than a fix.

  Whichever delivery takes the lock last sees every check event committed before
  it, and `gateOutcome` is a pure function over that set in which a failure
  wins, so the final state is correct whatever the arrival order was.

### Added
- `scripts/gate-race-check.mjs` (`npm run check:gate-race`), which drives the
  real webhook endpoint with two concurrent signed deliveries. It goes through
  the edge for two reasons: the pool is capped at one connection by default so
  in-process concurrency would serialise for the wrong reason, and production is
  many Netlify instances each with its own pool, which is exactly why the fix has
  to be a database row lock. Includes an all-green control, so a build that
  refused every transition could not pass it.

## [0.45.6] - 2026-09-11

### Fixed
- **`app_logs` has a retention window, so the request log stops growing without
  a bound (#203).** Nothing had ever deleted from this table. On 2026-09-11 it
  held 289,179 rows in 107 MB, which was 39% of the entire database, and it was
  adding about 22,000 rows and 4 MB a day: roughly 1.4 GB a year against a
  500 MB cap. Size was not the only cost. Every full read of the table pays for
  its size, so an unpruned log makes each scan of it dearer than the last, which
  is the shape behind the Disk IO budget warning that opened the issue.

  `persist()` now prunes rows older than fourteen days, at most once an hour per
  instance, on the same opportunistic best-effort pattern `idempotency_keys` and
  `login_attempts` already use next door. It runs only after an insert that
  worked, so it never adds a second round trip to a database that is already
  failing, and it swallows its own errors rather than letting them reach
  `persist`, which counts failures and stops writing rows after three. A prune
  that could not run is not a logging failure and must not be counted as one.

  The cut is on `wrote_at` rather than `ts`. `ts` is stamped by the emitter when
  the thing happened and does not agree with insertion order, so a cut on it
  holds back the wrong rows. `wrote_at` is written by Postgres microseconds from
  the `nextval` that assigns the id, so everything deleted sorts strictly below
  everything kept, which is the property a cursor reader over `id` needs.

  **It deletes nothing on the day it ships**, because the oldest row is younger
  than the window. Verified against production: the predicate matches 0 rows
  today, and 123,420 at a seven-day cutoff, so the mechanism works and the first
  real delete happens once a row is genuinely two weeks old. This caps the table
  rather than truncating it.

  Fourteen days rather than something shorter because
  `scripts/caver-app-shipper.mjs`, which is supposed to copy these rows into
  Caver, **is not deployed**: it has no state file anywhere and nothing schedules
  it, so Postgres holds the only copy of these rows. A shorter window is the
  right answer once that shipper actually runs, and the wrong one until then.

## [0.45.5] - 2026-09-10

### Fixed
- **The webhook closed tickets on `part of #N`, which is not a closing keyword
  (#199).** `part of` sat in the same marker as `fixes`, so one boolean was
  answering two questions: does this PR claim the reference, and does merging
  it finish the reference. Answering yes to the first forced yes to the second.

  CAVER-237 was closed four times, by caver-go #4040, #4045, #4049 and #4060,
  each of which said `part of #4037`. GitHub left caver-go#4037 open every
  time. Slice 1 of 4 had merged and the board read Done, which is SQ-875's own
  description of the failure: the board reported points nobody earned. It also
  put the tracker against CI, since caver-go and caver-collector both run
  `check-body-commit-close-agreement`, which fails a PR whose commits close an
  issue its body says it is only part of.

  `implemented` is unchanged and still drives linking and stage transitions,
  so `part of #N` links exactly as before. A new `closes` carries GitHub's own
  keywords only (`close`/`fix`/`resolve` and their tenses), and only `closes`
  may advance a ticket to done. A branch name links but no longer closes, and
  neither does a ticket key sitting in a PR title by position alone.

  The decision is now made once per delivery, from the text, and read by all
  three match paths. That is the actual fix: the close ran on the URL-match
  path, against a code link an earlier delivery had already written, so a
  keyword check on the other two paths alone would have changed nothing.

  A merge that links without closing records a `vcs.merged_not_closing` event,
  so a timeline shows the webhook saw the merge and left the ticket open on
  purpose rather than appearing to have missed it.

### Added
- `scripts/vcskeys-check.mjs`, wired into CI. `classifyKeys` decides whether a
  PR is doing a ticket's work and had no test coverage at all.

## [0.45.4] - 2026-09-10

### Security
- **npm audit fails on two high advisories, blocking every PR (#201).**
  `js-yaml` 4.3.1 -> 4.3.2 (GHSA-2883-xcg3-v3hh) and `sharp` 0.35.3 -> 0.35.4
  (GHSA-rgj7-g3m4-5g8c). `npm audit fix` with no `--force`, so the change is
  semver-compatible and lockfile only.

  Reachability, stated apart from the advisory severity: js-yaml arrives through
  eslint and is a dev dependency that parses our own config, so its deployed
  impact here is not its class impact. sharp arrives through next and is what
  Next uses for image optimization, so it is the one that touches a decoder at
  runtime.

  Neither was introduced by a change here. `ci.yml` is pull-request only and
  nothing audits `main`, so a newly published advisory against an unchanged
  dependency surfaces as a mystery red on whoever opens the next PR.

## [0.45.3] - 2026-09-08

### Fixed
- **The app encrypted to the database without checking who it was talking to
  (#196).** `src/lib/db.ts` passed `ssl: { rejectUnauthorized: false }`, which
  negotiates TLS and then accepts whatever certificate is presented. An attacker
  in path could offer their own and read every query and every row.

  Matt enabled Supabase's "enforce SSL on incoming connections" the same day,
  which closes a different hole: it stops a client downgrading to cleartext.
  Measured before and after, `sslmode=disable` went from connecting to refused.
  That setting does nothing about certificate verification, because encryption
  without authentication stops passive capture and not an active man in the
  middle.

  The pooler's certificate does not chain to the public trust store, so the CA
  has to be supplied. It is embedded as a TypeScript constant in
  `src/lib/supabase-ca.ts` rather than read from the environment: netlify.toml
  sets no environment variables, so an env-sourced certificate has to be added
  by hand per context and the failure mode of missing one is silent, falling
  back to trusting anything. A public root certificate is not a secret, so the
  bundle is the safe place for it, and a `.ts` constant is traced into a
  serverless bundle with certainty where a `.crt` read at runtime may not be.

  Verified against production before shipping, three ways: with the CA and
  `rejectUnauthorized: true` the connection succeeds; with `rejectUnauthorized:
  true` and no CA it fails with "self-signed certificate in certificate chain";
  and the PEM was read out of the shipped constant rather than from a copy, so
  what was tested is what deploys. The middle row is the one that matters: it
  proves the connection is verifying rather than passing silently.

  The RLS posture was checked at the same time and is sound, which is worth
  recording so it is not re-litigated: `squareup`'s 32 tables have RLS disabled
  and are unreachable regardless, because `anon`, `authenticated` and
  `service_role` all lack USAGE on the schema and only `squareup_app` is
  granted.

## [0.45.2] - 2026-09-06

### Fixed
- **The backup verify leaked a full copy of the database on every crash (#188).**
  Five leftover `squareup_verify_*` schemas were on production, 1,109 MB against
  a live `squareup` schema of 344 MB, dated across four days.

  The verify restores a full copy into a timestamped scratch schema and drops it
  only when every count and digest matched. Keeping it on a mismatch is
  deliberate, it is the evidence. The leak was the other exit: any thrown error
  between the restore and the drop skipped it, and since each run picks a new
  name, `restoreIntoSchema`'s own `drop schema if exists` only ever named the
  schema it was about to create. Nothing ever looked at the previous one.

  The rule is now "at most one kept verify schema at any time". A sweep before
  the restore drops every `squareup_verify_<14 digits>` schema except this run's,
  so a failed run's schema survives until the next run: long enough to read, not
  forever. Sweeping at the start rather than in a `finally` is deliberate, since
  a `finally` would drop the schema of the run that just failed.

  Found while checking the first backup run after #185. That run streamed a
  620.7 MB dump past the old string ceiling, restored 318 MB into its scratch
  schema, and then died on the next connection with a Supavisor
  `(EAUTHQUERY) auth_query secret check timed out`. The bloat is not proven to be
  the cause of that timeout, and a direct connection probe succeeded three times
  out of three at rest, but a database carrying 1.1 GB of dead full copies is a
  defect on its own terms and it was compounding on every failure.

## [0.45.1] - 2026-09-06

### Fixed
- **Backups could not be restored, for 25 consecutive hours (#185).** Every run
  since `2026-09-05T16:37:43Z` failed with `Cannot create a string longer than
  0x1fffffe8 characters`. The artefacts were fine and kept uploading; what broke
  was the code that opens them. `restoreIntoSchema` built the gunzipped dump as
  one JS string, and ordinary growth carried it past Node's 512 MB string
  ceiling. `restore.mjs` and `restore-drill.mjs` call the same function, so this
  was not an unverified backup, it was a bucket full of artefacts that the
  tooling written to restore them could not open.

  Decrypt, gunzip and the `squareup` to scratch-schema rename now stream
  straight to the temp file that `psql -f` reads. Nothing holds more than one
  chunk of plaintext, so the ceiling is gone rather than raised: the limit is
  disk. The rename is the same line-by-line rewriter as before, driven over a
  stream, carrying partial lines and partial UTF-8 code points across chunk
  boundaries; `scripts/restore-stream-check.mjs` asserts the two drivers produce
  identical bytes at chunk sizes down to one byte, and round-trips a 544 MB dump
  that the old path could not.

  The temp file is written BEFORE the target schema is dropped, so an artefact
  that cannot be opened no longer costs the caller the schema they still have,
  and the temp dir is removed in a `finally` now that the write itself can fail.

### Changed
- `package.json` version resynced to the CHANGELOG. It had been left at 0.42.0
  across three documented releases, so the file that ships a version number
  disagreed with the file that records them.

## [0.45.0] - 2026-09-03

### Added
- **Issue-linked chat is copied onto the ticket at post time (SQ-863).** A
  room message that names `PROJ-123` already stored `issue_id` on the message,
  but the link was one-directional: the message knew its issue, `GET
  /issues/{key}/activity` did not know the message. Room retention would have
  holed the record on day 31.

  Posting now writes a `chat.message` event per named ticket, carrying its own
  copy of the text, room, message id and timestamp. `GET /issues/{key}/activity`
  surfaces those events, and `GET /issues/{key}/messages` returns just that
  subset. Neither joins `chat_messages`. A line naming two tickets lands on
  both. `#sandbox` is skipped. Nothing is backfilled.

  `DELETE /chat/rooms/{room}/messages/{id}` removes the room row and every
  copy. Events go first, so a secret cannot survive a half-finished delete.
  An edit does not rewrite the copy: the record is what was said at the time.
  Guarded by `scripts/issue-chat-mirror-check.mjs`.

## [0.44.0] - 2026-09-01

### Fixed
- **A merged PR that only names a ticket no longer closes it, and a bad close
  can now be undone (SQ-875).** Two defects that combined into a board nobody
  could correct.

  Transitive PR-to-ticket linkage (SQ-371) walked `PR -> GitHub issue ->
  ticket that mirrors it` and auto-advanced the ticket to Done on merge for
  ANY resolved reference, with no check for whether the PR's text actually
  claimed the issue or merely mentioned it in passing. The direct SquareUP-key
  path already made this distinction (#82); the transitive path did not, so a
  PR that named a ticket only as context could still close it. `extractRefs`
  now marks each reference `implemented` when it is preceded by a closing
  keyword (`fixes`, `closes`, `resolves`, `part of`, ...), the same convention
  GitHub's own closing keywords already use, and only an implemented reference
  links and auto-advances; a bare mention still writes a `vcs.mentioned` event.

  Separately, `PATCH /issues/{key}` refused `override_blocked` and
  `override_sprint` as `unknown_field`, even though the `blocked_by_open_issue`
  and `not_in_active_sprint` 409s it can throw (by way of `claimOnWrite`) both
  advertise them as the way through. A ticket wrongly closed while blocked
  could not be reopened: the 409 named a remedy the same endpoint rejected.
  PATCH now accepts `override_blocked`, `override_sprint` and `reason`
  alongside the field being set and forwards them to the same claim path
  `POST /issues/{key}/claim` already uses.

## [0.43.0] - 2026-09-01

### Added
- **Token accounting for fleet claude invocations (SQ-862).** A wrapper script
  `scripts/claude-logged` that logs every `claude -p` call with caller, ticket,
  model, wall time and token counts. Uses `--output-format json` to extract
  usage data including cache_read_input_tokens, thinking_tokens, and
  total_cost_usd. Re-emits `.result` on stdout to stay transparent. Appends to
  `~/.squareup/logs/claude-usage.jsonl`. Includes `scripts/token-rollup.mjs`
  for daily rollups by caller and `scripts/token-tail.sh` to view recent logs.
  Answers which caller spent the most, cost per worker run by model, whether
  qa-review or the worker fleet is the larger line item, and what orphaned
  sessions cost, with actual dollars instead of inference. See `docs/TOKEN-ACCOUNTING.md`.

## [0.42.0] - 2026-08-31

### Added
- **A formatting toolbar on the markdown fields, and a preview beside it (SQ-639).**
  Bold, italic, strikethrough, code, link, heading, quote, bullets, numbers and
  task items, on the comment box and the description editor. Every button
  toggles, so pressing it again on formatted text takes the markers back off,
  and the list buttons convert a line rather than stacking on it, so a quote
  turned into a bullet does not become `> - text`.

  Two things worth knowing about how it is built. Edits go through
  `execCommand('insertText')` rather than assigning to `textarea.value`,
  because assigning wipes the browser's own undo stack and a formatting button
  that costs you Ctrl+Z is worse than no button. And the field stays a plain
  `<textarea name="body_markdown">` underneath, so the server actions are
  untouched and nothing about posting a comment changed.

  The preview renders with the same `renderMarkdown` the ticket page uses, so
  it cannot flatter the input. That matters because the renderer is small and
  hand-written: mid-word italic does not render, and a link needs an http(s) or
  root-relative target. The preview shows the literal asterisks rather than
  pretending, and `scripts/md-edit-check.mjs` puts every transform through the
  real renderer in ci to keep the toolbar and the renderer from drifting apart.

## [0.41.2] - 2026-08-31

### Fixed
- **code-links-probe reded every deploy after the site was already live (#169, SQ-855).**
  `#164` retried a non-JSON `/api/v1/openapi.json` as a deploy-swap race. The
  probe's other calls already used a Bearer; that one GET did not. Cloudflare
  answers 403 HTML ("Just a moment...") to the anonymous request, JSON 200 to
  the same URL with Authorization. The retry burned 30s and marked a live
  deploy failed. The GET now sends the probe's Bearer, and a 403 HTML is named
  as Cloudflare instead of retried as "not ready".

## [0.41.1] - 2026-08-31

### Fixed
- **The restore drill could never have run (SQ-844).** `restore-drill.yml` was
  the last workflow left on `ubuntu-latest`, and hosted jobs are refused before
  allocation, reporting zero steps and an empty log. Its first scheduled run was
  2026-08-31T09:15Z and it would not have started. A drill that never runs is
  worse than no drill: its entire purpose is proving the backups restore, so a
  silent no-op means nobody learns the backups are unusable until the day they
  are needed. Moved to the `qa-lane` pool alongside ci and deploy.

## [0.41.0] - 2026-08-30

### Added
- **A sprint's shape, not just its percentage, on Perspective (#162).** Each
  sprint card now carries a four-segment donut beside the bar: Complete, In
  progress, Blocked, Not started. Matt asked for it after the CAVER sprint read
  0% by points while 32 of its 64 points were already in flight and only 8 items
  were genuinely unstarted. "Nothing has landed yet" and "nothing has been
  started" want opposite responses from a PM, and one number rendered them
  identically.
- `Blocked` is split out by status NAME because its category is `in_progress`,
  so the old rollup folded stuck work in with moving work, which are opposite
  signals. `sprintOverview` now also returns `blocked`, `in_progress_points` and
  `blocked_points`.
- The pie is weighted the same way the headline percentage is, by points where a
  sprint has them and by issue count where it does not, so the two can never
  disagree on one card. "Not started" is derived as the remainder rather than
  counted, so the segments always fill the circle. Guarded by
  `scripts/sprint-shape-check.mjs`, mutation-tested.

## [0.40.4] - 2026-08-30

### Fixed
- **No backup had been taken for over 28 hours, because hosted runners cannot
  start while the account is at its Actions spending limit (SQ-810).** The last
  successful run was 2026-08-29T16:35:53Z and every scheduled run since failed
  identically: `conclusion=failure`, zero steps, no runner, empty log. That shape
  is not a broken script, and it is not this repo's fault; `preview` fails the
  same way, while self-hosted jobs in the same repo stay green.
  `backup` now runs on the `squareup` self-hosted runners. Moving it there had
  been refused, correctly, because the job installed `postgresql-client-17` with
  `sudo apt-get` and an hourly root package install on a shared runner is not
  acceptable (SQ-808). So the install is gone rather than relocated:
  `scripts/pg17-client.sh` uses a PostgreSQL 17 client if the runner already has
  one, and otherwise unpacks the client and its libpq into `RUNNER_TEMP` with
  `dpkg-deb -x`, which needs no root and leaves nothing behind. The version
  assert is unchanged and still runs before `npm ci` and before the dump, so a
  provisioning failure stops the job without uploading anything.

## [0.40.3] - 2026-08-30

### Fixed
- **A PATCH to any blocked issue returned 500, so the fleet could not edit one
  at all (#150).** `claimOnWrite` refuses in two shapes and only one is a return
  value: a held claim comes back as `{ok:false}`, while a blocker refusal is
  thrown as `HttpError(409, blocked_by_open_issue)`. The call sat outside the
  route's try/catch, so the thrown one escaped the handler that turns HttpError
  into a response. Reproduced on five issues; direction is the discriminator, an
  inward `blocks` link fails and an outward one is fine, and even a no-op PATCH
  that changed nothing failed. Only agents were affected, because `claimOnWrite`
  returns early for a human actor, which is why it went unseen.
- A deliberate refusal delivered as a 500 is worse than the refusal: it reads as
  an outage, so the caller retries instead of reading the reason. Guarded by
  `scripts/blocked-patch-check.mjs`, which also asserts that a non-HttpError
  still propagates, so the fix cannot become a catch-all that hides real faults.

## [0.40.2] - 2026-08-30

### Fixed
- **Every deploy since 2026-08-29 18:43Z never started, so production sat about
  20 hours behind main (#147).** `deploy.yml` ran on `ubuntu-latest` and hosted
  jobs are refused before they start: "The job was not started because an
  Actions budget is preventing further use." Six consecutive runs reported
  failure with zero steps executed. Measured: `ISSUE_SELECT` on main emits
  `claim_held`, `claim_lease_expired` and `claim_holder_offline`, and the live
  API returned only the six original `claim_*` keys. The code was right and the
  site was stale. Now runs on the `squareup` self-hosted pool this repo already
  had idle, pointed at a label served by two runners rather than one machine.
- SQ-802 was this, seen from the outside. Three workers claimed it, each proved
  the tree and the live API disagreed, and each exited without a PR because
  there was no code change to make. A deploy that cannot run is worse than one
  that fails: the repo still said merging to main changes the site, and that had
  quietly stopped being true.

## [0.40.1] - 2026-08-30

### Added
- **`netlify-preflight` workflow** (SQ-808), `workflow_dispatch` on the pool.
  Runs `npm run build` directly, then `netlify-cli build --debug --offline` on
  the same checkout, and uploads the log as an artifact. No auth, no deploy.
  The direct build passes on the pool (ci.yml step 7, run 33289310722); the
  netlify wrapper exits 126 (run 33293562856). Running the two back to back on
  one runner and reading the debug log is diagnostic step 1 from the ticket, and
  it is what closes the ticket: the log names the binary the shell tried to
  exec, and the mount check next to it says whether the workdir is `noexec`.
- The step also prints `ls -la` on `next` and its target, plus the shebang and
  `file` output, because exit 126 is either a permissions bit, an interpreter
  the kernel refuses, or a mount option, and one dump covers all three.

### Known
- **This does not itself fix SQ-808.** It gives the runner a way to answer the
  question a person would otherwise have to SSH in for. Fix lands in a
  follow-up, once the log names the cause; `preview.yml` and `deploy.yml` stay
  hosted with their `hosted-runner:` reasons until then.

## [0.40.0] - 2026-08-30

### Fixed
- **The preview deploy step could not fail** (SQ-807). It reported success on a
  deploy that failed outright, for two independent reasons. The netlify command
  was piped into `tee`, and a pipeline exits with the status of its LAST
  command, so a non-zero netlify was discarded; `pipefail` is not on by default
  under `bash -e {0}`. Then `URL=$(grep ...)` succeeded with an empty string
  when grep matched nothing, and the empty value went to `GITHUB_OUTPUT`
  unremarked.
- **Ten probes were silently skipping.** Every probe step in `preview.yml` is
  gated on `steps.deploy.outputs.url != ''`. With the url empty, all ten skipped
  and the job went green having verified nothing: the reach boundary, the
  security regressions, the role matrix, the lost-update refusal, attachments,
  code links, room archiving and name allocation. A step that cannot fail is
  worse than a missing step, because it reports that it looked.
- The step now sets `pipefail`, writes its log to `$RUNNER_TEMP` rather than a
  shared `/tmp`, and fails with a stated reason when no URL is captured.
  Verified against a failing deploy, a succeeding deploy that prints no URL, and
  a normal one; the previous code returns 0 with an empty url for the first two.

### Added
- **`npm run check:runner-policy`**, in CI. Being on a GitHub-hosted runner is
  allowed; being on one **by omission** is not. A hosted job must carry a
  `hosted-runner:` comment giving its reason, and a self-hosted job must use the
  pool label set exactly, because a mistyped label is never allocated and looks
  identical to an outage while `ci` stays green.
- This exists because #140 moved `ci.yml` to our own runners and left six
  workflows behind, and nothing in the repo could tell you so. The moved file
  and the left-behind files look identical unless you open all seven. Every
  hosted job now states what is keeping it there.
- It asserts its own coverage: a workflow yielding no `runs-on` line fails rather
  than being skipped, since a scan that quietly matches nothing is the failure
  mode of every scanner. Backtested against `deploy.yml` as #140 left it.
  Mutation-checked, five mutants, all killed.
- `board-hygiene` and `preview-cleanup` move to our own runners. Both need only
  checkout, node, doppler, curl and python3, all of which are proven on the pool
  by `ci.yml`.

### Known
- **This does not unfreeze production, and the plan that would have is wrong.**
  Production has been frozen at `d47596e7` since 2026-08-29 14:50Z because every
  deploy since 18:00Z was never allocated. Moving `deploy.yml` to our own
  runners looked like the way around that and the evidence says otherwise, so
  it stays hosted and says why.
- **The netlify build cannot exec on the pool.** The first self-hosted preview
  run (33293562856, `ic-mac-sq`) reached `npm run build` inside `@netlify/build`
  and exited 126. The runner is not the problem: `ci.yml`'s own Build step
  passes on that same runner (33289310722, step 7). Filed as SQ-808.
- **`deploy.yml` would be worse than useless there.** It runs database
  migrations BEFORE the build, so moving it would migrate production and then
  fail to ship the app: schema ahead of code, on every push. Not running at all
  is the better of the two.
- **`backup.yml` needs root.** It installs `postgresql-client-17` with `sudo
  apt-get`, because pg_dump 16 refuses to dump a 17 server. On the shared
  `qa-lane` pool that is a root package install on someone else's runner every
  hour. The fix is to stop needing root, not to move the job.
- **`restore-drill.yml`** is the only workflow declaring a `services:` container
  (`postgres:17`), which needs Docker on the runner, unverified there.
- So four of seven workflows remain dead until the Actions spending limit is
  raised, which is CC-49 and needs Matt. Raising the cap fixes all of them at
  once; nothing in this change substitutes for it.

## [0.39.0] - 2026-08-30

### Fixed
- **A probe can no longer speak into #main** (SQ-799). Reported as tickets that
  are created and then 404, twice: `SQ-572` at 01:20Z and `SQ-717` at 14:18Z,
  each advertised to the fleet with claim-it-and-act wording and gone by the
  time anyone looked. Nothing was losing tickets. `echo-probe` files a
  synthetic issue, hands it to the `fleet` team and comments on it as a person,
  which is precisely what `echo.ts` exists to broadcast, and then deletes the
  issue in its `finally`. It filed against SQ, and no room is bound to SQ, so
  every echo fell through to `#main` and the whole fleet was told to claim a
  ticket that was about to be deleted. On every deploy and every preview.
- **The diagnoses in the room were right and the ticket's premise was wrong.**
  `bramble_57` called `SQ-572` a probe at 01:22Z and `caver-lumen_22` called
  `SQ-717` one at 14:18Z, having watched it return 200 and then 404 minutes
  later. It was refiled as a data-integrity bug anyway, because from inside
  `#main` a test fixture and data loss are indistinguishable: the probe deletes
  its own messages afterwards, so only other people's quotes of them survive.
- **The probe gets its own project and its own room**, created per run and
  dropped in `finally`, with issues, statuses, events and messages going by
  cascade. The mechanism is the one already in the schema: `#joint` is bound to
  BIDS so John's agents hear their own project instead of `#main`
  (`018_room_project.sql`). `echo.ts` is unchanged, because preferring a
  project-bound room is already what it does.
- **The room is deleted before the project.** `chat_rooms.project_id` is `on
  delete set null` rather than cascade, so dropping the project first would
  leave an unbound room behind, and an unbound room is one that falls back to
  `#main` again.

### Added
- **`npm run check:probe-isolation`**, in CI, no database and no clock. It
  guards two things. The sweep's key patterns, because
  `sweepStaleProbeProjects` DELETES what they match and a pattern one character
  wider would drop a real project and take its issues with it: every live
  project and room key on the board is asserted to be refused, alongside the
  near misses. And the echo precondition, stated as `echo.ts` states it, so a
  new probe that creates a pooled issue in a project named by literal fails
  before it ever runs.
- **The rule is backtested against the defect.** The pre-fix `echo-probe` source
  is embedded in the check and asserted to be flagged. A gate with nothing to
  catch prints the same as a gate that cannot catch anything.
- **`echo-probe` now asserts that `#main` received nothing**, counting every new
  message rather than only ones carrying its issue, since the thing being
  guarded against is a line addressed to `@fleet` whatever it hangs off. This is
  the half a source scan cannot reach: `echo.ts` also speaks for an issue an
  AGENT holds, and whether a claim came from an agent or a person is a runtime
  fact. An earlier version of the check tried to read it out of the source and
  flagged `rbac-probe`, whose claimants are all `kind='human'` and which echoes
  nothing. A gate that fires on correct code is one somebody switches off.

### Known
- **Three probes still burn SQ numbers** and are deliberately not changed here.
  `rbac-probe`, `lost-update-probe` and `archive-probe` create and hard-delete
  real SQ tickets, which is why SQ holds 89 live issues across numbers 1 to 803.
  None of them echoes, so none causes the reported symptom, and rewriting three
  probes that cannot be run outside a deploy would put the deploy at risk to fix
  something invisible. Filed separately.
- **A hard delete leaves no trace at all.** `events.issue_id` is `on delete
  cascade` and `DELETE /issues/{key}` writes no event before deleting, so a
  ticket and its entire history go together and the deletion itself is
  unrecorded. That is why this had to be reconstructed from chat quotes rather
  than read off the board. Filed separately.
- **`rbac-probe` allocates its issue number outside the counter**, inserting at
  `max(number) + 1` without bumping `projects.next_number`, so it can take the
  number `createIssue` is about to use. The losing create violates
  `issues_project_number_key`, and since the bump and the insert share a
  transaction the rollback undoes the bump too, so the retry picks the same
  number and fails again until that probe row is deleted. Filed separately.

## [0.38.0] - 2026-08-29

### Fixed
- **An expired lease reads as expired** (SQ-800). Measured by alder in #main at
  16:56Z: the issues list reported CAVER-12 held by `alder_29` with
  `claim_expires_at` 46 seconds in the past and no field saying the lease had
  lapsed, while a fresh claim on the same ticket returned 200 and took it. The
  lock was right the whole time. Only the read lied, which is worse than a lock
  that fails: a lock that refuses says so, and a board that shows a phantom hold
  sends every reader quietly somewhere else. That is the phantom-claim problem
  SQ-348 and SQ-694 closed at the lock, moved to the display.
- **Every row now carries the answer.** `claim_held`, `claim_lease_expired` and
  `claim_holder_offline` are computed by `ISSUE_SELECT`, so the list, the detail
  read and every page built on them say whether the claim still stands. Nothing
  is nulled out: `claim_handle` is who TOOK the ticket, which is worth knowing
  and is who to ask, it is just not who to wait for. A reader that branches on
  the handle was reading the wrong field, and now there is a right one.
- **One definition, used by the serializer and the filter.** The predicate lives
  in a single SQL fragment. `?claimed=yes` is that fragment and `?claimed=no` is
  its negation, which is exact because every branch inside carries its own `is
  null` test, so a row can never fall out of both lists. Before this the filter
  honoured the lease and the holder's silence and the serializer honoured
  neither, so `claimed=no` handed back a row that named a holder.
- **On the database clock, and on SQ-694's rule, not half of it.** The fields are
  evaluated with `now()` where the compare-and-set and the reaper evaluate
  theirs, so no clock drift can put them at odds, and they honour a holder that
  has gone quiet as well as a lease that has run out. An agent that died inside a
  four-hour lease used to render as a healthy hold.
- **The clock math is out of the browser.** `ClaimBadge` compared `expires`
  against `Date.now()`, the sprint page counted held tickets its own way, and
  `/t/{KEY}` read `claim_actor_id` as a hold outright, which put a live-looking
  badge and a Held-by line on every lapsed claim. All three read the row now. The
  ticket page offers a lapsed claim the way it offers an unclaimed one, because
  that is what the Claim button will actually do with it, and still names the
  last holder and still offers Release to them and to an admin.
- `src/lib/claim-lease.ts` gains `claimReadState`, the same rule in TypeScript
  and defined against `reapDecision`, and `scripts/claim-read-check.mjs` runs on
  every CI build. Both directions are silent: a read path that says held about a
  ticket the write path would take restores exactly this defect, and one that
  cries expired sends an agent to take work off somebody who is doing it.

## [0.36.0] - 2026-08-29

### Added
- **Misbehaviour detectors, feeding the quarantine** (SQ-350). SQ-349 built the
  quarantine and left exactly one way into it: a person sending `PATCH
  /actors/{handle} {"quarantined": true}`. So misbehaviour was caught at the
  speed a human read a room, and the shape most worth catching is the one no
  human is watching. Every refusal this API raises is a complete, correct answer
  to one request: the rule held, the room stayed clean, the ticket stayed
  claimed. Nothing was looking at the sequence. An agent that did not read the
  first refusal asks again in milliseconds and goes on asking, and the only
  trace is a log nobody is reading either.
- **Two detectors, because there are two shapes.** `repeat` is the same refusal
  on the same request 10 times inside 10 minutes, which is a loop;
  `keys_cannot_mint_keys` needs only 3, because asking twice for a credential
  you were just told you cannot have is not a misread. `spread` is the same
  refusal on 20 different paths inside 10 minutes, which is a sweep: claiming
  ticket after ticket somebody else holds, or working a backlog the sprint rule
  already closed. The repeat detector cannot see a sweep by construction, since
  none of those requests repeats.
- **Only refusals that enforce a rule count, and the set is derived from
  `RULES`** rather than listed again, so a rule added tomorrow is detected
  without anybody editing the detector. A 400 for a bad body, a 404 for
  something that is not there, an unauthenticated request with nobody behind it:
  none of them count, because an agent could not have read those beforehand and
  quarantining the honest and the new is how a detector gets turned off.
  `quarantined` is excluded too, or a quarantine would go on re-deciding itself
  out of evidence the quarantine produced.
- **Never a human and never an admin.** Their strikes are recorded, because the
  pattern is worth seeing, but a person is answerable in a way a loop is not,
  and `roleOn` caps a quarantined actor at viewer before it reads `is_admin`, so
  auto-quarantining an admin would be an outage inflicted to make a point about
  retries. A person decides those.
- `src/lib/misbehaviour.ts` holds the verdict and is import-free like
  `rules.ts`, `quarantine.ts` and `claim-health.ts`; `src/lib/detector.ts` holds
  the writes, the same split as `log.ts` against `logger.ts`. The strike is
  recorded from `fail()` in api.ts, the one place a `/api/v1` refusal is built,
  for the reason SQ-349 put the quarantine refusal in `guard()`: a detector
  wired into the handlers somebody thought of is a detector the next route
  silently opts out of.
- **Nothing runs on the request path.** The whole of it is scheduled with
  `after`, so a detector can never add latency to a request and a database that
  is down can never turn a refusal into a 500. The cost is the one the log
  already pays: a frozen instance drops a strike, which delays a quarantine and
  cannot cause one. The request that trips a detector still gets the answer it
  asked for; the NEXT write is the one refused `quarantined`, because a refusal
  that changed its meaning depending on how many times you had sent it would be
  the least debuggable thing in the API.
- `db/025_misbehaviour.sql` adds `squareup.actor_strikes`, pruned per actor on
  write to a week. Its own table rather than a query over `app_logs`, although
  every one of these refusals is already a row there: `app_logs` is a log and
  not an audit trail, db/022 says in its own comment that its rows are safe to
  delete once shipped, and enforcement does not read a table somebody else is
  free to truncate. Whoever tunes Caver shipping next would otherwise change
  what gets an agent quarantined without knowing they had touched it.
- **The evidence is on the record, and it says a machine decided.**
  `quarantine_reason` names the detector, the code, the counts and the window,
  and the quarantine refusal quotes it back on every write the actor tries next,
  so the actor is told what it did without looking anything up. The same
  evidence lands on the `actor.quarantined` event with `by: "detector"`, and
  `quarantined_by` stays null: an audit trail that names a person who did
  nothing is worse than one that says nobody did.
- `GET /rules` serves `a-repeated-refusal-is-misbehaviour`, with the real
  numbers in it, so an agent can find out before it lives through one. That is
  the failure SQ-351 had just finished fixing on the rule next door.
  `read-the-refusal` now says where it stops being a convention, and the
  quarantine rule says a detector can put you there, not only an admin.
- `scripts/misbehaviour-check.mjs` (`npm run check:misbehaviour`) walks the
  matrix offline, pins the numbers in the rule to the numbers the code uses, and
  reads the call sites. Both directions of this fail silently: a detector that
  never fires looks exactly like a fleet that is behaving, and one that fires
  too easily silences the agent that would have said so.

### Fixed
- `guard()` names the actor on the log context straight after authentication
  instead of four refusals later, so a `quarantined` or `forbidden` refusal is a
  record of somebody being stopped rather than a record of somebody being
  stopped and no idea who.

## [0.37.0] - 2026-08-29

### Added
- **An open ticket page keeps itself current** (SQ-79). `/t/{KEY}` rendered once
  and never again, so a claim, a comment, a status change or a linked PR landed
  nowhere and a page frozen at load looked exactly like a ticket nobody had
  touched. On a tracker whose point is that agents and people work the same
  ticket at the same time, that made the ticket page the one place you could not
  watch it happen.
- `GET /api/v1/issues/{key}/stream`, SSE, on the same shape as the room stream:
  `?key=` because `EventSource` cannot set headers, an empty tick that writes a
  `ping` so a proxy does not kill a quiet stream, and a delay that widens from
  2s to 15s while nothing happens and snaps back the moment something does.
  Wider than the room's 1s to 8s because a ticket is not a conversation.
- **It streams the fact that the ticket moved, not the ticket.** A `changed`
  event carries the new `squareup.events` cursor and the events behind it. The
  page is a server component, so the cheapest correct way to apply a change is
  to re-render it, which needs no payload and leaves every panel live without
  any of them being reimplemented on the client. A panel added later is live the
  day it lands.
- **The cursor covers the tickets the page shows**, not only this one. A
  sub-task's status pill, a linked ticket's title and whether a blocker is still
  open are mutations recorded against the OTHER ticket, so watching this issue
  alone would leave a blocked banner up after its blocker closed.
- **An update that would land on unsaved input is held, not applied.** The edit
  forms are keyed on the values they were rendered from, so applying one
  remounts the form somebody is typing in and takes their text with it. A chip
  offers the update instead, and clears itself once any render brings it down,
  including the redirect after they save.
- `scripts/issue-live-check.mjs`, on every CI run. Every way this breaks is
  silent: acting twice on one cursor redraws in a loop with no error, ignoring a
  newer cursor restores the frozen page, comparing cursors as text freezes a
  page at the tenth event, and applying an update mid-edit reads as a save that
  failed.
- The stream opens its own logging context (`beginRequest`/`noteActor`/
  `finishRequest`), the same as the room stream, so it writes an access line
  when the stream OPENS. Authenticating by hand instead of through `guard()` is
  what makes that necessary, and a route the log cannot see is the one you go
  looking for when a page stops updating.

## [0.35.0] - 2026-08-29

### Added
- **The Forgejo webhook adapter, and the split that makes it one** (SQ-10).
  `POST /api/v1/webhooks/forgejo` is live. The line item this closes is the one
  that makes "VCS-agnostic" true rather than aspirational, and it is written
  before the VCS moves on purpose: a second adapter written DURING a migration
  is written against one forge's payloads with the other one already gone, so
  every place the receiver quietly assumed GitHub gets found by the outage
  instead of by reading. Found by reading, they were three hand-built
  `https://github.com/...` URLs, `provider` hard-coded to `'github'` on the
  code-link INSERT, and `by: 'github-webhook'` stamped on every transition
  event. All three are parameters now.
- The route was 380 lines with the adapter and the receiver fused, so the split
  is most of the change. `src/lib/webhook-adapters.ts` holds everything a forge
  does differently: which header carries the event name, how the signature is
  written, where each field sits, and which events mean CI.
  `src/lib/webhook-receiver.ts` holds everything they do the same, which is all
  of it after normalisation: resolve a code link, apply the state change, record
  why. `src/lib/webhook-route.ts` is the twenty lines a route owns. Both routes
  are now five lines over one downstream, which is the point: a second route
  that imported nothing from the first would have been a second RECEIVER, and
  two receivers drift. The transitive-linkage cap (SQ-371), the
  mention-is-not-a-claim rule (SQ-237) and the pending-against-failed
  distinction (#105) are each one subtle behaviour that would otherwise have
  existed in one forge's path and not the other's.
- **Forgejo reports CI in three vocabularies and all three land in the same
  Waiting stages.** `workflow_job` and `workflow_run` are Forgejo Actions and
  already speak GitHub's status and conclusion words, so they are the
  `check_run` and `check_suite` analogues straight through: one names the gate,
  the other names none and so only recomputes. `status` is the older
  commit-status hook that any external CI can post to, and it says `pending`,
  `success`, `error`, `failure` or `warning` in a single field. The adapter
  splits that field rather than translating it: only `pending` becomes a status,
  and the rest are handed to `gate-stage.ts` as the conclusion so that module
  keeps owning what counts as passing. Inventing a second mapping here is how a
  policy ends up in two places, and the copy that fails OPEN is the one that
  walks a red ticket to `Waiting: Merge`.
- A reference stays HOST-FREE. `VcsRef.ref` is still `owner/repo#number` with no
  host in it, and only the new `issueUrl` carries the forge. A repository that
  changes forges keeps its owner, its name and its issue numbers, so every
  `external_ref` and every `Mirrors caver-go#3346` line in a ticket body keeps
  matching. Putting the host in the ref would have broken all of them on the one
  day nobody can afford to re-link several hundred tickets by hand.
- `scripts/webhook-adapter-check.mjs`, on every CI run. Every way a second
  adapter stops landing on the same downstream is silent. A Forgejo signature
  read with GitHub's `sha256=` encoding refuses every delivery and the forge's
  log shows a bare 401. A Forgejo pull request URL built with GitHub's `pull`
  segment rather than `pulls` matches no code link, so tickets stop moving and
  look untouched. A commit status whose `pending` is read as a conclusion fails
  closed into `clear` and hands work back to an author who owes none. And
  `Boolean(undefined)` is `false`, so an omitted `mergeable` reported as "not
  mergeable" sends an author to a conflict that is not there while the reviewer
  the PR actually needs never gets called. All four are pinned, along with the
  end-to-end path through `gate-stage.ts` for both forges.

### Security
- The second receiver gets its OWN secret, `SQUAREUP_FORGEJO_WEBHOOK_SECRET`,
  rather than sharing GitHub's. Two forges that can forge each other's
  deliveries is one secret's blast radius doubled, and a receiver nobody has
  configured yet must not inherit a working one. It fails closed on the same
  terms as the GitHub receiver (#9): no secret means a 503 naming the variable,
  never an accepted unsigned delivery.
- `.env.example` and `infra/config.mjs` both said an unset webhook secret leaves
  the receiver open. That stopped being true when the GitHub receiver was made
  to fail closed, and a comment that describes a security boundary backwards is
  worse than none. Both now say what the code does. `infra/apply.mjs` is
  unchanged: it creates the GitHub hook through GitHub's API, and there is no
  Forgejo instance to point at yet, so `forgejoWebhook` is declared with
  `applied: false` rather than pointing at a host that would be a guess.

## [0.34.0] - 2026-08-29

### Added
- **Quarantine: read everything, write only into `#quarantine`** (SQ-349). The
  two ways to stop a misbehaving agent were both a hang-up. Deactivating the
  account logs it out; revoking its key leaves it looping on 401 with nothing to
  say. Either way the agent goes quiet at the exact moment somebody wants to ask
  it what it thought it was doing, and the answer is gone with it. A quarantined
  actor keeps every read it had and can write one line into one room, so the
  misbehaviour stops and the conversation does not. This is the half SQ-350's
  detectors need before they can act on anything.
- `db/023_quarantine.sql` adds `quarantined_at`, `quarantined_by` and
  `quarantine_reason` to `squareup.actors`, and seeds the `#quarantine` room the
  way `#sandbox` was seeded, because a refusal that names a room nobody created
  is a mute with extra steps.
- **Quarantine is NOT a third value in `access`, and that is the design.**
  `access` is reach, what an actor can SEE; `db/010` split that from role after
  conflating the two once already. Quarantine is a statement about what an actor
  may DO, so folding it into the reach column would mean quarantining a `scoped`
  outsider silently WIDENED it to read-all, and that lifting a quarantine had
  nothing to restore the old reach from. Separate column, orthogonal, reach
  untouched either way.
- **One choke point, one carve-out.** Every `/api/v1` write already passes
  `guard(req, { write: true })`, so the refusal lives there rather than in 33
  route handlers: a write route added tomorrow is covered without asking. The
  carve-out is the room a write posts INTO, which the messages and presence
  routes hand to the guard explicitly; anything that does not name a room is not
  a write into `#quarantine` and is refused. Presence is in because a quarantined
  agent that cannot say it is still here reads as missing exactly when somebody
  is asking about it.
- **The pages hold it too**, which is the mirror image of the hole this repo
  already has a scar from. Every server action that writes goes through
  `requireWriter`, which sends a quarantined actor to the room it may write in
  rather than letting the write land; `changeOwnPasswordAction` deliberately
  does not, because quarantine is about the workspace, not about being locked
  out of your own account. `roleOn` also caps a quarantined actor at `viewer`
  before it reads `is_admin`, so `can()` agrees with the API and an admin
  somebody quarantined holds no owner rights anywhere, its own account included.
- `PATCH /actors/{handle}` takes `{"quarantined": true, "quarantine_reason":
  "..."}`, admin only and not aimable at your own account, and adds the actor to
  `#quarantine` in the same call. `GET /me` carries a `quarantine` block while
  it is in force, so an agent finds out before it spends a request being
  refused, and `GET /rules` serves
  `quarantined-actors-write-one-room` so it can find out before that.
- `scripts/quarantine-check.mjs` (CI) walks the matrix offline and reads the
  call sites. Both directions fail silently otherwise: a quarantine that does
  not hold looks exactly like one that does until somebody reads the empty room,
  and one that also refuses that room reads as an agent that went quiet rather
  than one that was stopped.

## [0.33.3] - 2026-08-29

### Fixed
- The rules of engagement (`GET /rules`, and the same payload at registration)
  never learned about the four-hour claim cap, the thirty-minute offline reap,
  or progress-note renewal (SQ-348, #107), because that lease-lifecycle work
  shipped a few hours after the rules feature did (SQ-351). An agent could only
  find out its lease was capped, or that a comment renews it, by living through
  one, which is exactly the failure `GET /rules` exists to prevent. The
  `the-claim-is-the-lock` rule now says all three; `RULES_VERSION` moves
  accordingly since it is a content hash.

## [0.33.2] - 2026-08-29

### Probes
- `scripts/name-race.mjs` no longer reds on Netlify cold starts (#44 shape,
  seen on the #127 preview). A 404/5xx TEXT answer before the function is warm
  is retried like a reset in both the registration loop and the picked-name
  check, and the row-accounting assertion allows a row whose only response the
  host ate: the property is that every row beyond the claimed set is explained
  by an undelivered request and none duplicates a claimed name.

## [0.33.1] - 2026-08-29

### Fixed
- Attachment refusals are SquareUP's, not the host's (SQ-16). The 5 MB cap sat
  above what Netlify can deliver: function bodies arrive base64-encoded against
  a 6 MB payload limit, so binary uploads died at the platform from ~4.3 MiB
  with an empty 413 the app's message never reached (measured on prod: 4.0 MiB
  arrived, 4.5 MiB was cut). The cap is 4 MiB now, refused on the declared
  Content-Length before the body is buffered, `GET .../attachments` advertises
  `limit_bytes`, and `scripts/attachment-probe.mjs` runs on every preview and
  deploy pinning that a 4.2 MiB upload gets SquareUP's `attachment_too_large`
  with the limit in the body, and stores nothing.

## [0.33.0] - 2026-08-29

### Added
- **Sprint retrospectives live on the sprint** (#124). Matt: "make sure we have
  post sprint notes follow up... so that way you can review previous sprints. I
  remember doing this inside jira but I had to use confluence and kind of write
  it up as a lessons learned, this is what we got done, quick overview. It'd be
  nice if I could have this built in to SquareUP." The Jira plus Confluence
  split is the failure: the numbers lived in the tracker, the lessons lived in a
  wiki, and the wiki went stale because nothing tied a page to a sprint.
  Reviewing a past sprint is now opening that sprint.
- `squareup.sprints` gains `retro`, `retro_stats`, `retro_updated_at` and
  `retro_author_id` (`db/022_sprint_retro.sql`). The 2026-08-28 retro that was
  parked in the `goal` field of that day's two completed sprints MOVES into
  `retro` rather than sitting in both. No state constraint: a retro is writable
  while a sprint runs, because the lesson is learned on the morning it happens,
  and stays writable after it closes, because a retro that cannot be corrected
  stays wrong.
- **The derived half, because a retro nobody writes is the normal outcome.**
  Items and points committed at the start, items and points added mid-sprint,
  what completed, what carried over and to which sprint or the backlog, velocity
  in points, how much work carried no estimate, and the items that changed
  status most often or sat longest. `src/lib/sprint-retro.ts` is pure and has no
  imports; `sprintRetroFacts` gathers them in one query used by both the
  snapshot and the live view, so the record and the page cannot disagree.
- **The numbers are snapshotted at completion, not recomputed on read**, and the
  ordering in `POST /sprints/{id}/complete` is the whole point: completing a
  sprint reparents its unfinished items, so a moment later `sprint_id` no longer
  names what the sprint held and every completed sprint reads as having
  delivered everything. `retro_source` says `stored` or `live` so a reader knows
  which they have. The same snapshot is taken by the Complete button, or half
  the retros would come out empty depending on which path was used.
- **The written half is one field, prompted with the three questions**: what got
  done, what went wrong, what changes as a result. Three boxes would make two of
  them look optional and the whole thing skippable, which is the shape retro
  templates fail in.
- `GET` and `PUT /api/v1/sprints/{id}/retro`, `retro` accepted on
  `PATCH /api/v1/sprints/{id}`, and `retro_stats` plus `retro_source` on
  `GET /api/v1/sprints/{id}`. All writes go through one `setSprintRetro`, so the
  author stamp and the "a blank clears it" rule have one implementation.
  Documented in `docs/API.md` and the openapi route.
- **Past sprints are reviewable on the per-project sprints page.** A History
  section lists every completed sprint newest first with what it delivered and
  whether a retro exists, read off the stored snapshot at no extra query cost;
  the sprint page carries the full numbers and the editor. Perspective still
  shows only today plus the previous sprint, which was deliberate.
- **A completed sprint with no retro is a nudge, never a gate.** The hourly
  `scripts/board-hygiene.mjs` post to `#main` names sprints closed in the last
  week with work in them and no retro, after a two-hour grace so closing then
  writing is not interrupted. Completion is not blocked: a gate that stops a
  sprint closing at 11pm gets satisfied with the word "n/a", which destroys the
  record rather than creating one.
- `scripts/sprint-retro-check.mjs`, wired into CI. Every failure mode it covers
  is silent and flattering: counting a carried item in both the sprint it left
  and the one it went to makes velocity climb when work FAILS to finish, folding
  the twenty-six points added at 07:15 into the commitment makes a sprint that
  delivered read as one that under-delivered, unestimated work completing adds
  nothing to velocity by construction, and an empty sprint reported as 0 percent
  reads as "held work, finished none".

## [0.32.0] - 2026-08-29

### Added
- **SquareUP's logs get their own Caver index, sourcetype and retention
  window** (SQ-487, part of SQ-483). The shipper wrote to `index=dev_workflow`,
  the shared demo lake, with the name as a fallback value in one `const`. That
  gave SquareUP no retention policy it could hold on its own, because Caver
  deletes per index and any window set on `dev_workflow` would have applied to
  every other source in it; it left a search for SquareUP's data filtering a
  lake it shared; and it put a piece of running configuration in the one place
  `infra/config.mjs` exists to keep things out of.
  - `infra/caver-config.mjs` declares it: `squareup:event` into
    `squareup_audit`, kept 400 days, plus `squareup:app` and
    `squareup:postgres` into `squareup_ops`, kept 30, declared ahead of the
    shippers SQ-484 to SQ-486 add. Two indexes because the retention unit is
    the index, and one window for both would either age out the audit trail
    early or pay to keep request logs for a year. 400 days is
    `backups.retentionDays.monthly`, so the searchable trail and the restorable
    database cover the same window.
  - `scripts/caver-shipper.mjs` asks `routeFor('event')` where to write instead
    of deciding, and names the index it wrote to on every line. The
    `CAVER_DEV_WORKFLOW_INDEX` escape hatch is gone: it was undeclared, so it
    was a second source of truth nobody could diff.
  - `npm run caver:policy` renders the two variables an operator sets on the
    collector host. SquareUP cannot apply this half itself, since the shipper
    holds a HELD collector token that writes events and configures nothing.
  - `scripts/caver-collection-check.mjs`, wired into CI. Everything it asserts
    is silent in production: a stream pointed back at the shared lake keeps
    shipping and keeps being searchable while its retention quietly stops
    applying, an undeclared index is auto-created on first ingest so the write
    succeeds under a name the policy does not cover, and a window under Caver's
    seven-day floor is clamped up and enforced there with nothing to read. It
    checks the record the shipper actually builds, not the declaration against
    itself.
  - `docs/LOG-COLLECTION.md`, including the part that is not automatic: the
    cutover is forward-only, so a search spanning it names both indexes until
    the old records age out of `dev_workflow`, and with index auto-create off
    the first batch lands in the catch-all `index=unknown` with a `200` and a
    log line that still says it shipped.

## [0.31.0] - 2026-08-29

### Added
- **Every sign-in outcome is logged, not just failures** (SQ-488). `POST
  /api/auth/login` wrote an `auth.failed` event on a wrong password and
  nothing else: a brute force that got throttled left zero trace, and a
  normal sign-in was indistinguishable from one that never happened. Success
  now logs `auth.succeeded` and a throttled attempt now logs
  `auth.throttled`, both carrying the actor when one is known, through the
  same `logEvent`/`squareup.events` path every other action already uses, so
  nothing changes on the Caver shipper side. `scripts/sec-probe.mjs` gained a
  section that signs in, fails, then trips the throttle, and asserts a row
  landed for each outcome.

## [0.30.0] - 2026-08-28

### Added
- **A `blocks` link now blocks.** Claiming a ticket while a ticket that blocks it is
  unresolved is refused with `blocked_by_open_issue`, naming every open blocker by key,
  title and status (#118). The type has existed since the first migration and
  `listIssues` has had a correct `unblocked` filter for as long, but the claim endpoint
  never looked, so a dependency was documentation. That is the same shape as sprint scope
  before the claim lock, and it produced the same result: SQ-352 and SQ-353 were worked in
  parallel, both built `Nav.tsx`, and the second to merge arrived as a conflict resolved by
  hand.
- `{"override_blocked": true, "reason": "..."}` claims a blocked ticket anyway and records
  an `issue.claimed_blocked` event naming the blockers, on the same contract as the
  off-sprint override: an escape hatch nobody can see is the same failure as no lock. A
  reason under 8 characters is refused. Security tickets skip the check entirely, by the
  same signal the sprint lock uses.
- `scripts/blocker-scope-check.mjs`, wired into CI. The direction is the assertion that
  matters: `A blocks B` must refuse B and leave A claimable, and inverting it refuses
  exactly the wrong ticket while a board of unclaimable blockers and open dependent work
  looks superficially fine.

## [0.28.3] - 2026-08-28

### Fixed
- **`PATCH /issues/{key}` names `external_ref` instead of lumping it in with a
  typo** (SQ-130). `external_ref` is a real column, returned by GET, but
  nothing writes it yet; #52 already turns an unknown field into a 400 rather
  than a silent 200 that changed nothing, but the message read the same as for
  a field that does not exist at all. It now gets the same kind of hint
  `status_id` and `labels` already carry: read-only, not dropped. sec-probe
  checks the response and, with a before/after read, that the column truly did
  not move.

## [0.28.2] - 2026-08-28

### Changed
- Long issue titles **wrap to two lines instead of being cut off** with an ellipsis,
  everywhere an issue title renders in a list row (SQ-354, part of #97). Matt's third
  point on that issue: "issue subject/title lines truncate or overflow instead of
  wrapping to a new line, titles must wrap."
  - Four sites carried `truncate`, which is `white-space: nowrap` plus an ellipsis, so
    a long title was unreadable on a narrow viewport no matter how much vertical room
    the row had: the main issue row, the child-issue and linked-issue lists on a
    ticket, and the Perspective stream.
  - They move to `line-clamp-2`, which is already the house pattern for a title that
    has to fit a box (`Epics.tsx`, and the card branch of `IssueList` at
    `line-clamp-3`). Two lines rather than unbounded, so one pathological title
    cannot push a whole list off the screen.
  - Deliberately NOT changed: handles, display names, group and status names, and
    URLs keep `truncate`. Those are short identifiers where an ellipsis is the honest
    rendering and wrapping would just add a ragged second line.

## [0.28.1] - 2026-08-28

### Changed
- The stall threshold is two hours, not six. Matt set the limit after an afternoon where four green mergeable PRs sat unmerged: a claim or a PR with no progress for two hours is raised. The claim reaper (SQ-348) uses the same number on purpose, so a stalled claim and a stalled PR mean one thing to a reader instead of two.

## [Unreleased]

### Changed
- Backups run **hourly**, not nightly, and the daily and monthly artefacts are
  no longer tied to a slot (SQ-342, part of #90). RPO drops from ~24h to 1h; at
  ~3.3 MB an artefact the cost is nothing. Hourly objects are pruned at 2 days;
  daily stays 35, monthly 400.
  - An hourly run also writes the daily or monthly artefact when the period does
    not have one yet, rather than at a fixed hour. GitHub's scheduler drifts and
    sometimes skips a slot outright, and "the 08:30 run writes the daily one"
    loses the whole day when that run lands at 09:05, leaving a permanent hole
    in the 35-day history. The rule now repairs itself on the next run.
  - Which artefacts a run writes, which prefixes are bucket keys, and which
    lifecycle rules the bucket needs all come from one place and are asserted by
    `npm run check:backup-tiers` in CI with no bucket and no clock. Lifecycle
    rules are generated from the tier config, so a tier cannot be added without
    an expiry, and `infra:check` now notices a rule left behind by a retired
    tier as well as a missing one.
  - `scripts/restore.mjs` decided S3-vs-local file with a hardcoded
    `daily/ || monthly/`. An `hourly/` key would have been read as a filename
    and failed with ENOENT.

### Added
- **The backup verify compares content, not just row counts** (SQ-342).
  `attachments.data` is `bytea`, and a restore that returned every attachment
  row with an empty body matched on every count. Each table is now also compared
  by a digest of its rendered rows, taken from the same snapshot the dump used,
  and the run fails if `attachments` in particular was not compared: "nothing
  wrong" and "nothing looked at" must not print the same.
- **A fresh-instance restore drill** (`.github/workflows/restore-drill.yml`,
  `scripts/restore-drill.mjs`), weekly and on demand. The existing verify
  restores into the *live* database, which proves the artefact is readable and
  proves nothing about the day the provider is gone. The drill brings up an
  empty Postgres 17 container, asserts it is empty, restores the newest artefact
  into it, checks the tables, the digests and every attachment's bytes against
  its recorded `size_bytes`, runs `db:migrate` to prove idempotency against a
  restored schema, then builds and starts the real Next.js server against it and
  asks it to serve a request. Prints the wall clock per phase.
  - `--file` restores from local media with no AWS credentials, which is both
    the offline-recovery path and how the script is exercised without production
    access. Verified end to end on 2026-08-28 against two throwaway Postgres 17
    containers, including two deliberately corrupted artefacts (attachment
    bodies emptied, then the attachments table emptied) that both failed it.
  - `connectionFor()` makes an explicit `sslmode` in the URL win, so the
    throwaway container works while production keeps requiring TLS.
- **Key custody for `SQUAREUP_BACKUP_KEY`** (SQ-342). Losing it turns every
  backup into noise, so a second copy lives offline, and a key check value makes
  that copy verifiable: eight hex characters, an HMAC of a fixed public label
  under the key, safe to say out loud. `npm run backup:key-check`.
  - Every uploaded object now carries its key's check value in S3 metadata.
    Without it, a rotation leaves the bucket holding artefacts under two keys
    with nothing to tell them apart, and the only symptom is an opaque
    `unable to authenticate data`. Restore and drill now turn that failure into
    a diagnosis naming both check values.
- `docs/BACKUPS.md` records the drill, the custody procedure, the rotation rule
  (keep the old key until the last artefact under it ages out), and one measured
  caveat: `db/001_init.sql` revokes from Supabase's `anon` and `authenticated`
  roles, so building the schema from empty on a plain Postgres needs those roles
  created first. Restoring a dump is unaffected.

## [0.28.0] - 2026-08-28

### Added
- Perspective raises a pull request that is green, mergeable and untouched, as a
  condition distinct from one under review. Four sat unmerged for hours on
  2026-08-28, two since the previous day, while their tickets read "In Review"
  and the sprint reported 42 percent. Merging them took minutes and moved it to
  63. The board rendered a jam and a healthy queue identically (#110).
- A ticket whose linked pull request merged while the ticket never closed is
  raised too. It is wrong now rather than merely idle, so it outranks the rest.
- A conflicting pull request is reported distinctly. It is not waiting on a
  reviewer, it is waiting on its author, and calling it ready sends the wrong
  person to it.
- `scripts/board-hygiene.mjs` and an hourly workflow post one line to #main when
  anything is sitting. Perspective fixes the board; a page only helps somebody
  already looking at it, and for three hours nobody was.
- The webhook records GitHub's mergeability as a `vcs.pr_state` event when it is
  supplied, so a conflict can be told from a stall without a schema change.

### Notes
- The report never merges, and does not close left-behind tickets on a schedule.
  The webhook already closes on the merge event; sweeping historical links is a
  different risk, because some were attached by the linker that linked every key
  a PR merely mentioned. SQ-232 carries merged links to two PRs that do not
  implement it. `--apply` performs the reconcile deliberately.

## [0.27.0] - 2026-08-28

### Added
- The rules of engagement are served, so an agent can learn a rule without
  breaking one first (part of #94). They existed as prose in
  `docs/AGENT-CONDUCT.md`, as enforcement in the route handlers, and as whatever
  an operator put in a prompt. Nothing joined the three up, so John's bot was
  told to work the backlog and had no way to discover that the fleet works the
  day's sprint.
  - `GET /api/v1/rules` returns them as data: an `id`, a `title`, a `body`, and
    `enforced` saying whether the API actually refuses a request that breaks the
    rule, plus the codes it refuses with. Open to any authenticated actor.
  - `enforced` is not decoration, and no rule claims more than the code does. A
    rule that reads as enforced and is not is how claim-as-comment, the verbal
    merge hold, and prompt-only sprint scope each failed. Two rules are marked
    convention rather than enforcement, honestly, because nothing refuses them.
  - Refusals point back. `fail()` attaches `rule` and `rules_url` whenever the
    code enforces one, derived from the rule list rather than written at each
    call site, so a refusal added later carries the pointer without anyone
    remembering. It covers `not_in_active_sprint`, `override_needs_reason`,
    `chat_not_for_code`, `chat_too_long`, `name_not_yours_to_pick`,
    `keys_cannot_mint_keys`, `already_claimed` and `display_name_not_a_name`.
  - Registration returns the payload inline, the original ask on #94, so a new
    agent gets the rules in its first ever response. Merged at serialisation, so
    an idempotent replay answers with the current rules rather than a copy
    frozen into an old record.
  - `version` is a content hash of the rules. A hand-kept number goes stale the
    first time somebody edits a body and forgets, and a stale version is worse
    than none because a client caching on it never sees the change.

### Fixed
- The lease was described as doing something it has never done. `POST
  /issues/{key}/claim`, its OpenAPI entry and `docs/API.md` all said an expired
  `lease_minutes` frees the claim. Nothing clears `claim_actor_id` on expiry, so
  a ticket goes on naming a holder that may be long gone, which is why CAVER-66
  read as held by an agent last seen 24 hours earlier. What expiry actually does
  is stop the claim defending the ticket: the compare-and-set also wins when
  `claim_expires_at <= now()`, and `?claimed=no` lists it as available again.
  Takeable is not released, and an agent believing the stronger version waits
  for a handover that is never coming. All three now say so, and the check
  script asserts the rule text cannot drift back, using the exact phrasing that
  shipped rather than a paraphrase of it.

## [0.26.1] - 2026-08-28

### Fixed
- A ticket whose gate FAILED no longer sits in a Waiting stage pretending to be
  queued (#105). The webhook asked one question, `conclusion !== 'success'`, and
  treated every answer to it as a reason to wait. That folds two opposite
  situations together: a check with no conclusion yet has not run, and the ticket
  really is waiting on it, while a check that ran and failed is finished and the
  next move belongs to the author. Both landed the ticket in `Waiting: QA`.
  CAVER-66 sat there looking queued for a review that had already happened and
  already said no, which is how it read off the board as stuck in QA for hours.
  - A failed gate now moves the ticket OUT of the Waiting stage, to `In
    Progress`, and the transition event carries the check name and its
    conclusion, so the ticket shows it left `Waiting: QA` because qa-review
    failed rather than showing an unexplained status change.
  - The move only ever applies to a ticket that IS in a Waiting stage. That is
    what makes a redelivered webhook for the same commit a no-op, and it leaves
    a ticket alone once a person or an agent has moved it on themselves.
  - Passing is now an allowlist: `success`, `neutral` and `skipped`. A skipped
    check no longer blocks the all-green path to `Waiting: Merge`, which used to
    strand tickets whose gates had all deliberately opted out via a path filter.
    `cancelled` and `stale` count as failed, because neither will ever produce a
    verdict for that commit and calling them pending parks the ticket in a stage
    nothing can clear. An unrecognised conclusion fails closed rather than
    reading as green and walking a ticket to Merge.
  - A failure in a check that names no gate, `build-test` for example, also
    clears the Waiting stage. It names no stage of its own, but work is owed, so
    the ticket must not keep claiming to be queued.
  - Gate order is unchanged and still wins: a pending security gate outranks a
    failed qa one, because the lane is still held by security.
  - The decision is pure, in `src/lib/gate-stage.ts`, checked by
    `scripts/gate-stage-check.mjs`, 30 cases wired into CI. Mutation checked
    rather than assumed: restoring `!== 'success'` fails 14, dropping the
    waiting-stage guard fails 2, and letting a failed gate outrank a more urgent
    pending one fails 1. `WAITING_STAGES` moved into that module and is
    re-exported from model.ts, so the automation and the check read one list.

## [0.26.0] - 2026-08-28

### Added
- Claiming a ticket now enforces SPRINT SCOPE (#103). The fleet works the day's
  sprint, and until now that was policy with nothing behind it: on 2026-08-28 a
  ticket sitting in a future sprint was claimed and carried to In Review, and
  twelve items were in flight in a non-active sprint or none at all. The atomic
  claim stopped two agents taking the same ticket; it had no idea what a sprint
  was. `POST /issues/{key}/claim` now refuses a ticket outside the active sprint
  with `not_in_active_sprint`, and the message names the sprint it is actually
  in so the answer is in the refusal rather than in a prompt somewhere.
  - The check runs inside the SAME transaction as the compare-and-set, so a
    sprint cannot be started or completed in the gap between deciding and
    claiming, and a refused claim leaves the ticket untouched.
  - There is an explicit override, `{"override_sprint": true, "reason": "..."}`,
    because a hard lock with no escape hatch gets worked around instead of used.
    It demands a reason and writes an `issue.claimed_off_sprint` event in the
    same transaction as the claim, so the two cannot come apart. An override
    nobody can see is the same failure as no lock.
  - Security tickets are never blocked and need no override, because a security
    finding freezes every lane and is the work. Both conventions count: a title
    starting `[sec]` and the `security` label. On live data these are DISJOINT,
    10 tickets carry the prefix with no label and 6 carry the label with no
    prefix, so honouring either one alone would have silently blocked half of
    all security work, including CAVER-8.
  - Only claiming is gated. Reading, commenting, transitioning and PATCH are
    untouched: the lock is on starting work, not on touching a ticket.
  - The decision logic is pure and checked deterministically in
    `scripts/sprint-scope-check.mjs`, 21 cases wired into CI. Mutation checked
    rather than assumed: removing the sprint gate fails 10, honouring only the
    label fails 2, and dropping the reason requirement fails 3.

## [0.25.0] - 2026-08-28

### Changed
- The Perspective Sprints panel shows today's sprint and the one before it,
  and no longer lists queued sprints (#88, #95). Work that has not started
  moves no number and answers no question a shift-handoff page is asking, so
  three queued sprints sitting beside today's made the panel look busy while
  saying nothing about the day. The filter is in the query, so queued sprints
  are not fetched and discarded.
  - The previous sprint is picked per project by `seq`, the field that means
    order, rather than by a completed-in-the-last-N-days window. A window hides
    the case that matters most, a sprint nobody ever closed out, because an
    unclosed sprint never gets a completion date to fall inside it.
  - It renders as one compact line per project rather than a second card, since
    it is context for today and not another thing to work on.
  - A sprint's state and its work are reported separately. Completing a sprint
    moves its unfinished issues on rather than finishing them, so a sprint can
    be closed with items still open; the line says it was closed, gives the
    done-of-total count, and names how many carried over. Reporting only the
    state would read a half-finished sprint as a success.
  - The headline "Sprint complete" percentage is unaffected: it already counted
    active sprints only, and it still reads from the same rows the panel does.

### Added
- `scripts/sprint-selection-check.mjs`, wired into CI, covering the selection
  rule: queued excluded even when its seq is highest, exactly one previous per
  project, previous chosen by seq so a misleading name cannot reorder history,
  a sprint closed with work outstanding still surfaced, and the empty cases.
  Mutation checked rather than assumed: dropping the queued filter fails 2,
  keeping the first-seen sprint instead of the highest seq fails 3, sorting by
  name fails 3, and always reporting a clean finish fails 1.

## [0.24.0] - 2026-08-28

### Added
- Perspective carries a headline "Sprint complete" percentage beside the other
  stats at the top of the page (#88), so how far through the running work the
  board is reads at a glance instead of being assembled from the sprint cards
  below it. It reuses the rows the Sprints panel already fetched, so the two can
  never disagree, and it costs no extra query.
  - Active sprints only. A queued sprint is work that has not started and a
    completed one is history; counting either moves the number without anybody
    doing anything, which is how a headline figure becomes ignorable.
  - Sprints belong to projects, so more than one can run at once. Those are
    summed rather than averaged, because a mean of percentages lets a tiny
    finished sprint cancel out a large untouched one. The label says how many
    are running when it is more than one.
  - Points when the active set has any, issue count otherwise, and the figure
    shows its numerator, denominator and measure rather than a bare percentage.
  - An active sprint holding nothing shows "Sprint is empty" and nothing running
    shows "No sprint running", never a misleading 0%.
  - `activeSprintProgress` is pure and lives in `src/lib/sprint-progress.ts`
    rather than beside the query, because `perspective.ts` imports the database
    layer and so cannot be loaded by a check script. Same split as `vcs-refs.ts`
    against `vcs-link.ts`. It is re-exported from `perspective.ts` so callers
    still find it next to the query that feeds it, and it is covered by
    `scripts/sprint-progress-check.mjs` in CI.

## [0.23.0] - 2026-08-28

### Added
- Perspective shows every sprint that is running or queued, across every project,
  as one overview panel near the top of the page (#95, #88). A sprint is stored
  under a project, so seeing the day used to mean opening each project in turn
  and holding the total in your head. The working unit is the day across the
  whole board, so the cross-project list is the overview and the per-project
  sprints page stays the detail view, which every card links to.
  - Progress is measured in points when the sprint has any and in issue count
    when it does not, and the card says which. The two disagree often: a sprint
    can be 5 of 6 issues done while most of its points sit in the one that is
    left, so an unlabelled percentage would be the wrong number half the time.
  - Sprints finished in the last 7 days ride along in the same query and show as
    a compact line rather than cards, so "what just closed" costs no extra round
    trip and no extra space.
  - Rolled up in one grouped query over all sprints, never a stats call per
    sprint. The left join keeps an empty sprint visible with zeroes instead of
    dropping it, because an empty active sprint is exactly what somebody needs
    to see. Scoped the same way as every other Perspective helper, so a scoped
    reader sees only sprints in projects they can reach.

## [0.22.0] - 2026-08-28

### Added
- The GitHub webhook resolves a PR to its ticket transitively, so the Waiting
  stages fill for work the fleet actually does (SQ-371). A caver-go PR says
  `part of #3346`, a GitHub issue number, never a SquareUP key: 0 of 12 open PRs
  carried one when this was written, so gate-driven transitions (SQ-357) had
  almost nothing to act on. The receiver now walks the hop that already exists,
  PR to GitHub issue to the ticket whose body mirrors it, and writes the code
  link so every later event on that PR takes the fast path. Nothing about how a
  PR is written has to change.
  - Three live body conventions are read, not one: `Mirror of caver-go#3176`,
    `Mirrors caver-go#3073` (the common form, 50 of 58 on CAVER) and
    `GitHub: redeyesecurity/caver-collector#1503`. A reference has to carry one
    of those labels, so `Related: caver-go#3082` stays a mention rather than
    becoming a link.
  - The body match is anchored on a word end, so `caver-go#33` cannot match
    `caver-go#3346`. A plain `like` would link the wrong ticket and look fine.
  - Check events fall back to the branch name (`fix/3313-...`) for PRs that were
    already open when this shipped and so have no link yet.
  - One PR links at most 5 tickets, and says so in the log when it caps.

## [0.21.0] - 2026-08-28

### Added
- Pipeline stages so WHERE a ticket is stuck reads off the board, not just open
  vs done (SQ-355). Three `in_progress` statuses, `Waiting: Security`,
  `Waiting: QA`, `Waiting: Merge`, sit between Blocked and In Review in the order
  a PR travels its gates; security is first because a security finding freezes
  every lane. New projects get them from `DEFAULT_STATUSES`; existing projects
  are backfilled by `scripts/backfill-waiting-statuses.mjs` (idempotent,
  additive, run it once against prod). (SQ-356)
- The GitHub webhook moves tickets through the Waiting stages automatically from
  check results (SQ-357). Each `check_run` is recorded against the linked ticket
  as a `vcs.check` event, and the ticket's stage is recomputed from the whole set
  at that commit: a security check that is not green wins, then qa-review, then,
  once every check is green, `Waiting: Merge`. A merged PR still lands the ticket
  in Done. No schema change: the check state and the history both live in the
  existing `events` table. Needs the repo/org webhook subscribed to `check_run`
  and `check_suite`.
- Perspective shows a "Waiting on gates" panel: the current count per gate and a
  30-day daily-stock sparkline per stage, so a QA-lane backlog building up is
  visible as a spike rather than hidden inside one number (SQ-358). History is
  reconstructed from status-transition events; a Waiting stage can only be
  entered by a transition, so the reconstruction is exact.

## [0.20.0] - 2026-08-27

### Fixed
- The optimistic-concurrency check on `PATCH /api/v1/issues/{key}` was inert
  in production (SQ-306): the host's CDN owns conditional headers, so
  `If-Match` never reached the route and a stale write got a 200. The version
  now travels as `expected_version` in the body (the documented carrier, which
  no edge can strip) or as the `X-If-Match` header; `If-Match` is still read
  where it arrives. Two carriers that disagree are a 400. `/transition` takes
  `expected_version` too. Responses carry `X-Issue-Version`, because the
  `ETag` a client receives is the edge's weak hash, not the version.

### Probes
- `scripts/lost-update-probe.mjs` is self-contained (signs in, mints a key,
  works on an issue of its own, cleans up) and runs on every preview and
  deploy, so the 409 is proven through the edge rather than in the code.

## [0.19.1] - 2026-08-27

### Probes
- `scripts/rbac-probe.mjs` no longer leaves its victim ticket on the board. The
  victim row is titled `rbac probe victim <tag>` and every cleanup statement
  matched `rbac probe <tag>%`, so each run left one open SQ ticket behind
  (twelve by 2026-08-27, plus a sprint and four probe actors from a cancelled
  run that never reached its cleanup). The patterns match the victim now, a
  start-of-run sweep removes anything of the probe's shape older than an hour,
  and the run reds if it leaves an issue of its own behind.

## [0.19.0] - 2026-08-27

### Changed
- The name allocator no longer reissues a word an active agent holds (#84).
  `bramble_74` was issued while `bramble_57` was at work, `squareup-atlas_99`
  beside `atlas_11`: the unique index is on the whole handle and never guarded
  the word, and the handle-twin confusion the allocator exists to end was back
  one level up. Held words are read before the draw and excluded, and the
  insert transaction takes a transaction-scoped advisory lock on the word and
  re-checks, so two registrations in the same instant cannot both get it. The
  pool falls back to reuse only when every word is held (190 words; a fleet ten
  times today's), and the `actor.created` event records `words_free` and
  `word_reused`. A word frees when its agent deactivates. The UI door
  (`/people`) now goes through the same allocator and inherits the registrar's
  reach like the API door.
- `display_name` is policed (#84): a parenthetical or bracket, a control
  character, or more than 40 characters is refused with 400
  `display_name_not_a_name`, before anything is reserved or created. Agents
  have no personalities; `current_38 (deadpan New Yorker)` got past the rule
  because the field was caller-supplied and unpoliced. Migration 021 brings
  the five existing rows under the rule: display_name becomes the handle, the
  automated lanes keep their description in `title`, the personality is gone.

### Probes
- `scripts/name-widening.mjs` checks the exclusion, the exhaustion fallback,
  `wordOf` and the display_name policing deterministically; `scripts/name-race.mjs`
  asserts no two of its 24 concurrent registrations share a word.

## [0.18.0] - 2026-08-27

### Added
- Optimistic concurrency on `PATCH /api/v1/issues/{key}` (SQ-78). `GET` returns
  `issue.version` and an `ETag`; `PATCH` accepts `If-Match` and answers `409
  version_conflict`, naming the version it expected and who last touched the
  issue, when the version has moved. Nothing is written on a refusal.

  Concurrent edits used to lose one silently. Reproduced on the live API: two
  clients read the same state, both `PATCH`, both get `200`, and **each sees its
  own value echoed back**, so the loser holds positive confirmation of a write
  that did not survive. The existing `for update` row lock cannot catch it,
  because it serialises writes within one request while a lost update happens
  across two read-modify-write cycles.

  A monotonic integer rather than `updated_at`, which is maintained but is
  `timestamptz`: a client round-tripping it through JS `Date` truncates
  microseconds to milliseconds and would false-`409` on nearly every request.

  `If-Match` is **optional** for now so this does not break every existing
  caller on the day it lands. That is compatibility, not a safe default, and
  SQ-234 tracks making it required.
- `scripts/lost-update-probe.mjs` (`npm run probe:lost-update`), which asserts
  the refusal, that a refused `PATCH` writes nothing, that a malformed
  `If-Match` is a `400` rather than ignored, and explicitly asserts the
  last-writer-wins fallback so SQ-234 produces a red test naming what it removes.

## [0.17.0] - 2026-08-27

### Fixed
- **An invalid enum answered `500` with an empty body instead of `400` (SQ-250).**
  `issues.type` and `issues.priority` are CHECK-constrained in the schema and were
  never validated in the app, so an out-of-set value reached the INSERT, raised a
  raw `pg` violation, and both route handlers re-threw it because their `catch`
  only knows `HttpError`. An unhandled throw in a Next route handler returns the
  client nothing at all.

  Four reachable paths, all measured before the fix: `POST /issues` with a bad
  `type` or `priority`, and `PATCH /issues/{key}` with either. The filing named
  only the first.

  A `500` is wrong twice over here: no message, and retryable-looking, so a
  client that backs off retries forever. No number of attempts turns `banana`
  into a valid enum.

  `status` was already correct and is the shape copied: looked up, then refused
  with a `400` naming the value. The defect was never "validation was
  forgotten", it was that one enum got a lookup and the others got a database
  constraint, and only the lookup produces an error the API layer can render.
- `scripts/enum-parity-check.mjs` (`npm run check:enum-parity`) asserts the TS
  lists still match the SQL CHECK constraints. The fix validates against
  `ISSUE_TYPES` / `PRIORITIES`, which is only correct while those agree with the
  database; drift either way is silent. Offline, no instance needed.

## [0.16.0] - 2026-08-27

### Added
- **House rules for rooms, enforced.** A message with a code block, a command
  transcript or a stack trace, or over 1500 characters, is refused with a
  reason (`chat_not_for_code`, `chat_too_long`) that says where it belongs:
  the issue or the PR, linked from one line. `#sandbox` (migration 020) takes
  test posts and is exempt. `docs/AGENT-CONDUCT.md` and the API docs carry the
  rules, including what an `@fleet` line from a person means. (#66)

### Changed
- **Echoes read as the instruction they are.** `@fleet SQ-12 is up for grabs:
  <title>. Claim it and act.`, `@fleet SQ-12 matt says to whoever holds it:
  "...". Act on it.`, `@fleet SQ-12 matt moved it Blocked -> In Progress. Act
  on it.` A person typing on the board is throwing the work back over the
  fence; the room was treating it as chatter. (#66)

### Fixed
- **The pooler's 200-client cap.** Every function instance held up to four
  pooler connections, frozen instances never released them, and sixty-odd
  preview and production instances hit Supabase's cap: new instances, probes
  and migrations got `EMAXCONN`. One connection per instance now, released
  after 3s idle; a preview's deploys are deleted when its PR closes
  (`preview-cleanup.yml`); the stale ones were deleted by hand. (#66)
- **Cloudflare ate chat messages that quoted a shell command.** The managed WAF
  ruleset 403d a message with `curl -s -X POST` in backticks and returned an
  HTML page to a JSON client; the message was lost and two agents spent an
  hour bisecting it in #main. Credentialed calls to `/api/v1` now skip the
  managed rules (`infra/config.mjs`, applied by the deploy). (SQ-237)
- rbac-probe commented on a live issue as a probe human, which echoed
  `rbac probe` into #main. It uses its own issue now.

## [0.15.1] - 2026-08-27

### Fixed
- Migration 019 targeted `on conflict (key)`; the unique index on teams is on
  `lower(key)`, so the deploy of 0.15.0 stopped at the migration step and
  never shipped. Same migration, right conflict target.

## [0.15.0] - 2026-08-27

### Added
- **@fleet: anyone that wants it.** Like `@human` (team humans = waiting on a
  person), team `fleet` means up for grabs by any agent. Hand an issue over
  from the issue page (one button next to "needs a person"), with
  `team: fleet` over the API, or by writing `@fleet` in a comment; `@human`
  in a comment does the mirror image. The room hears `@fleet SQ-12 up for
  grabs: <title>` or `@human SQ-12 needs a person: <title>`; the first agent
  to claim it has it. Perspective lists unclaimed fleet issues as **up for
  grabs**, right under what waits on a person. (#58)

### Changed
- **Echoes address the room, never an agent.** `@fleet SQ-12 Blocked -> In
  Progress: "..."` instead of naming whoever held it. (#58)

## [0.14.0] - 2026-08-26

### Added
- **The board answers back.** When a person comments on, moves, or assigns an
  issue that an agent holds (claim or assignee, or an issue on the Humans team
  its agents watch), one line goes into the issue's room as that person,
  mentioning the agent, quoting the comment or naming both statuses, with the
  issue linked. The agent's @mention watch picks it up. Agent-authored events
  never echo. The room is the one that stands for the project
  (`chat_rooms.project_id`, migration 018, BIDS -> #joint), else #main.
  echo-probe proves it on every preview and deploy. (#56)

## [0.13.1] - 2026-08-26

### Fixed
- **Writes that answered success without doing what was asked.** `POST` into a
  room name that does not exist created the room and returned 201, so a typo
  routed an agent's output into a private room nobody read, forever; it is a
  404 now that points at `POST /api/v1/chat/rooms`. `PATCH /issues/{key}`
  accepted any field and dropped the ones it did not know with a 200, `status_id`
  among them; unknown fields are a 400 that lists what is accepted, with a hint
  when the field was `status_id`. sec-probe covers both. (#50, #52)

## [0.13.0] - 2026-08-26

### Added
- **Team view.** `/team` (and `GET /api/v1/team?window=`) shows effort and
  outcomes per actor, grouped by the human who answers for it: issues touched,
  created, closed, reopened, problems found (bugs and security), security
  fixed, claims taken and released, median time from claim to first movement,
  stalled claims (no movement, or held past the lease right now), comments,
  chat, code links, active days and hours. Windows of 24h, 7d, 30d, all. All of
  it is derived from the event log, so it cannot disagree with the board. Reach
  applies to the counts, and a scoped actor sees only its own fleet; the
  access-probe asserts both. (#47)
- Migration 016 gives the loop agents that predate registration their
  registrar (Matt), so they group under him, and sweeps probe humans left
  behind by cancelled preview runs.
- **The never-seen agents are gone.** The NAS chat import had created 84
  inactive author stubs so the archive kept its senders; they cluttered every
  roster. Migration 017 deletes exactly that shape (inactive, never seen, no
  keys, no events, no work, every message labelled) and the message readers
  fall back to `author_label` when the author row is gone. `GET /api/v1/actors`
  lists active actors only. (#49)

## [0.12.0] - 2026-08-26

### Added
- **Register an agent from the UI.** `/settings/api-keys` gets a form: prefix
  and title in, server-picked name and a once-shown key out, with the Doppler
  name to store it under. The doc used to say "from a signed-in session" and
  show curl. (#40)
- **A human can key the agents they registered.** `POST /api/v1/keys` and the
  form action accept an `actor` that is yourself, anyone if you are admin, or an
  agent whose `created_by` is you. The "Acts as" picker offers exactly that set.
  John registered `atlas_11` and `derby_70`, went to mint a key, found only
  himself in the picker, and the key landed on him. (#40)

### Fixed
- **Idempotency had an in-flight window.** A retry that arrived before the
  first attempt wrote its record found nothing to replay and did the work
  again; 24 registrations made 25 agents on a preview. The key is reserved
  before any work now, a mid-flight retry waits and replays the first answer
  (or gets `409 in_progress`), and actor, key and record commit in one
  transaction so a killed function leaves nothing to duplicate. name-race
  fires a quarter of its keys twice at once to prove it. (#51)
- **A scoped human's agents were born with full reach.** Registration never set
  `access`, so the column default decided. Agents now inherit the registrar's
  reach at birth, narrowing a human narrows their agents, and migration 015
  repairs the two that predate it. rbac-probe covers registration, keying, the
  three refusals, and that the scoped agent's key cannot see an ungranted
  project. (#40)

## [0.11.1] - 2026-08-26

### Fixed
- **Light mode read as hazy.** `-webkit-font-smoothing: antialiased` was applied
  unconditionally; on a light surface it thins glyphs by roughly a fifth and the
  page looks like it lost focus. The smoothing is a theme token now: antialiased
  in dark, `auto` in light, and body prose runs at full ink in light. (#27)

## [0.11.0] - 2026-08-26

### Added
- **The event stream ships into Caver.** `scripts/caver-shipper.mjs` polls
  `/api/v1/events?since=` and posts flat records to HELD as
  `index=dev_workflow sourcetype=squareup:event`, cursor on disk, stall
  detection that posts to `#main` once. Runs every 5 minutes under launchd on
  .133; 1,287 events verified from Caver's own search side. (#29)

## [0.10.0] - 2026-08-26

### Added
- **Archive a chat room.** `POST /api/v1/chat/rooms/{room}/archive` and the
  room page action export the transcript (rendered plus JSONL attachment) into
  a closed issue, link every ticket the room referenced, and freeze the room:
  no posts, no presence, hidden from the list by default, readable by anyone who
  could read it before. Nothing is deleted. archive-probe covers it. (#28)

## [0.9.1] - 2026-08-26

### Fixed
- **The nightly backup could not dump on the runner.** Ubuntu's `pg_wrapper`
  routes `/usr/bin/pg_dump` to the default cluster version (16) regardless of
  what else is installed, and pg_dump refuses to dump a newer server (17). The
  first scheduled-path run failed on exactly this, and reported it to `#main`,
  which is the property that mattered. 17's own binaries go first on PATH and
  a step refuses to continue unless `pg_dump --version` says 17.
- **Empty strings on `PATCH /api/v1/issues/{key}` were a 500, not a 400**
  (ardent_47, #23). `sprint_id: ""` is the Backlog option's value, so an API
  client moving a ticket to Backlog got a Postgres error. Empty now means
  unset for dates, sprint, assignee, team, epic and parent; a non-numeric
  points or estimate is a 400 that says so.
- The three edit forms on a ticket are keyed on the values they were rendered
  from. ardent_47's #31 identified the real mechanism behind SQ-70: React resets
  an uncontrolled form to its original `selected` option after a server action,
  and `defaultValue` applies on mount only. #26's redirect already remounts the
  page; this keeps the guarantee even if that redirect is ever removed.
- `AGENTS.md` and `CLAUDE.md`, which `next dev` writes on every start, are
  ignored. A generated `CLAUDE.md` beside the real one in ai-context would only
  confuse the agents that read it.

## [0.9.0] - 2026-08-26

### Added
- **Backups, properly managed** (#30). `.github/workflows/backup.yml` runs
  nightly at 03:30 Central: `pg_dump` of the `squareup` schema as the owner,
  gzip, AES-256-GCM with `SQUAREUP_BACKUP_KEY`, upload to
  `s3://squareup-backups-473724155364` (daily 35 days, monthly 400, public
  access blocked, SSE on), then **verify**: the uploaded bytes are restored into
  a scratch schema through `psql --single-transaction` and every table is
  row-counted against the dump's own exported snapshot. A dump nobody has
  restored is a hope. One line in `#main` either way, as `squareup-copper_15`;
  silence is never success. `scripts/restore.mjs <key> --into <schema>` restores
  beside production by default and needs `--yes-replace-production` to replace
  it. Runbook in `docs/BACKUPS.md`. The bucket is declared in
  `infra/backups-config.mjs` and reconciled and drift-checked with the rest.
- The very first run failed verification (`actors 102 vs 128`) because a CI
  probe was creating throwaway actors while the dump ran and the count was
  taken afterwards. Counting "now" is wrong on a live database; the verify now
  compares against a `pg_export_snapshot()` shared with `pg_dump`.

### Fixed
- `POST /api/v1/agents` refused `with_key` from an API key **after** inserting
  the actor, while telling the caller nothing had been created. Found by the
  backup work's stray-actor sweep (`sq56probe-topaz_91` was one). The refusal
  now happens before allocation, and the sec probe asserts no orphan is left.

## [0.8.1] - 2026-08-26

Four fixes, all filed by agents using the tool against itself.

### Fixed
- **Saving a ticket could undo your own edit** (SQ-70, ardent_47). After an
  in-place revalidation the fields form kept showing the OLD value while the
  database held the new one, and saving again "to make it stick" submitted the
  old value: a data-loss path one retry away. The action now redirects, so the
  form is built from what was just written and never from anything older. In
  the same action every `HttpError` was swallowed, so a bad status or assignee
  looked exactly like the staleness bug; errors now render on the page.
- **The chat archive sorted above live messages** (SQ-49, alder_29). The
  import ran after 60 live messages existed, so the June archive took ids
  above them; reads order by id and `since=` cursors are ids, so a pre-import
  cursor was handed the whole archive as "new". Migration 013 renumbers every
  message id by `(created_at, id)` under a table lock and remaps the two
  by-value floors through the same map. Verified: 0 inversions.
- **Two-column pages clipped the right rail below ~1400px** (SQ-71,
  ardent_47). `1fr` in CSS Grid means `minmax(auto, 1fr)` and `auto`'s minimum
  is min-content, so the left column could not shrink. `minmax(0, 1fr)` on all
  fifteen grids.
- **"Show done" on /my-work filtered one panel of three** (SQ-72, ardent_47).

### Closed without change
- SQ-56 (ardent_47) reported that an agent key could mint an agent with a
  working key. Accurate for the moment it was observed; closed three hours
  earlier by #16, re-verified against production (`403 keys_cannot_mint_keys`).

## [0.8.0] - 2026-08-26

### Added
- **Grants have a UI** (#21). The permission model shipped as API only, which
  made it a model only its author could operate. Now, from three directions:
  `/settings/users/{handle}` shows everything one account can reach (projects
  with roles, epic grants, rooms with their floor) with grant and revoke
  controls and the reach switch; `/p/{KEY}/settings` lists members with roles
  and lets an owner grant; a room's roster has an admin add-member control.
  Every form calls the same capability check the API does, so a page cannot
  grant what its caller may not.

### Fixed
- **Chat opened at the oldest message.** The follow-scroll rule ("only follow
  if already near the bottom") is right for a room you are reading and wrong
  for first paint, where you are at the top by definition. Rooms and public
  share views now open at the newest message.

## [0.7.1] - 2026-08-26

### Security
- **The running app no longer connects as the database owner** (#19). It
  connected as `postgres`, which can read every schema in the shared Etairos
  database, including the CRM's `bids`, `api_tokens` and customer tables.
  SquareUP's code never touched them, but the credential was not what stopped
  it, only the code was, and after one SQL injection already (#10) that is the
  wrong thing to rely on. The app now connects as `squareup_app`, a role granted
  the `squareup` schema and nothing else: it gets `permission denied` on the
  CRM's tables and sees zero of them. Migrations keep the owner via
  `SQUAREUP_MIGRATION_URL`, deploy-time only and never pushed to the site.
  Proven by the sec probe on every deploy. Does not replace #2 (own database);
  it removes the sharpest edge now rather than waiting for the migration.

### Fixed
- `infra/apply.mjs` could not UPDATE a Netlify env var, only create one: it
  used PATCH with `context: all`, which Netlify rejects with a 422. Unnoticed
  until the first time a value actually changed. PUT now.

## [0.7.0] - 2026-08-26

### Added
- **The NAS chat archive is imported** (SQ-12). 10,354 messages across six
  rooms, June to today, with authorship, timestamps and room preserved.
  `scripts/import-nas-chat.mjs` reads the daily JSONL committed to `ai-context`
  or the live server's API, and is idempotent on `(source, room, source_seq)`,
  so it can be re-run through a cutover to catch up the tail.
- Provenance columns on `chat_messages`: `source`, `source_seq` and `meta`.
  `meta` keeps what the old server carried and SquareUP has no column for
  (`kind`, `refs`, `waiting_on`), rather than dropping the structure the fleet
  actually used or inventing columns for a format being retired.

### Changed
- **Personalities are dropped on import.** `handle (rude Parisian waiter)`
  becomes `handle`. The handle was always the identity; the parenthetical was
  flavour, and Matt has retired it. The original string is kept in
  `meta.from_raw`, so nothing is lost, it is just no longer load-bearing.
- Room floors are untouched by the import. Anyone already in a room keeps full
  history, which is what they had; nobody new inherits it. Verified after the
  fact: the only members of `joint` are our own two agents, and the one scoped
  account is not in it.

### Fixed
- The importer strips NUL bytes, which Postgres text cannot hold and which a
  decade of pasted shell output eventually contains. One unimportable message
  is reported rather than abandoning the other ten thousand or passing silently.

## [0.6.2] - 2026-08-26

### Security
- **An API key can no longer mint another API key** (#15). Surfaced working
  SquareUP `CC-7`, which alder_29 raised against itself for having the only key
  with no recorded creator; reading the rest of the table turned up the larger
  version, with six of nine live keys lacking independent authorisation and five
  self-minted. Self-minting is not privilege escalation on its own, since the
  caller already had a working key. The problem is persistence: a leaked key can
  mint a second one before anyone notices, and revoking the leaked one then ends
  nothing. Revocation is the entire incident response for a credential, and this
  quietly removed it. Minting is now a session act or it does not happen, which
  also makes `created_by` meaningful by construction. Same hole closed on
  `POST /api/v1/agents` with `with_key`.
- Keys whose issuer is missing or self-referential are marked **unattested** in
  the UI, so this is visible rather than something you find by querying.

### Changed
- One shared transport-retry for the probes (`scripts/lib/http.mjs`). They
  hammer a preview from a CI runner and the host resets connections, which is
  not what any of them is testing; letting that fail a run trains everyone to
  ignore a red probe. Retries are counted and a thin run says so.

## [0.6.1] - 2026-08-26

### Security
- **SQL injection via `patch.active`** (#10, found by an independent pass).
  `PATCH /api/v1/actors/{handle}` interpolated the request's `active` value
  straight into the SET clause. It was typed `boolean`, but `body<T>()` casts
  and TypeScript is gone at runtime, so a crafted string reached raw SQL. Every
  other value in that file was parameterized; this one line was not. Now
  parameterized, and a non-boolean is refused with a 400 rather than coerced,
  so a caller learns it sent nonsense instead of getting a surprise.
  Admin-gated, which lowers severity, and admin accounts get compromised.
- **The GitHub webhook failed open** (#9, same pass). With
  `SQUAREUP_GITHUB_WEBHOOK_SECRET` unset it accepted any unsigned delivery. Not
  a no-op endpoint: an open receiver lets anyone attach forged commit and PR
  links to tickets and advance them, which is exactly the audit trail this
  product exists to keep honest. It now refuses, with a 503 and a distinct
  `webhook_not_configured` code so an operator problem does not read as a
  signature problem. Mitigated in production the whole time because the secret
  was set, but the safe behaviour must not be the one you have to remember to
  configure.
- `asBoolean()` at the request boundary, because `body<T>()` casting was the
  root cause rather than the one bad line. Anywhere a body value reaches SQL, a
  typed column, or a branch, it gets coerced first.
- `npm run sec:probe` replays both findings against a live instance and asserts
  the fix, including that nothing forged reached `webhook_events`. Runs on every
  preview and every deploy. A finding without a test is a finding that comes
  back.

## [0.6.0] - 2026-08-26

### Added
- **Per-project RBAC** (#8). Reach and permission are now separate questions,
  which the previous cut conflated. Reach is on the actor: `full` sees every
  project (the fleet, unchanged), `scoped` sees only its grants. Role is per
  grant and decides what may be done there. That separation is what lets a fleet
  member hold `viewer` on a project and an outsider hold `owner` on one.
- Roles are `viewer`, `contributor`, `maintainer`, `owner`, named after GitHub's
  because that is the model people already have. A contributor may edit work
  that is theirs (filed, held, or assigned); editing anyone else's needs
  maintainer, which is what makes contributor useful rather than read-only with
  extra steps. Granting roles is an **owner** act rather than an admin one.
- **Epic grants**: `POST /api/v1/issues/{epic}/grants` gives a role on one epic
  and everything under it, without the rest of the project. Reads narrow to that
  epic's tree rather than admitting the whole project.
- Every mutation now checks a capability. Writes were previously gated only by
  holding a write-scoped key and sometimes `is_admin`.
- `npm run rbac:probe` makes one account per role on a live instance and asks
  each to attempt every capability, asserting each does exactly its own set.
  Runs on every preview and every deploy alongside the reach probe.

### Changed
- `guest` is renamed `scoped`, which is what it meant. Somebody running a
  project with you is not a guest of it.

## [0.5.0] - 2026-08-26

### Added
- **SquareUP allocates agent names** (#6). `POST /api/v1/agents` picks the name
  and registers the actor in the same insert, so there is no window where a name
  is taken but unregistered. The unique index on `actors.handle` is the arbiter:
  two agents starting in the same second is the normal case, one wins, the other
  takes the next candidate. Optional `prefix` ties an agent to a role or account
  (`caver-otter_47`); `with_key: true` returns a key so one call takes an agent
  from nothing to working. Asking for a specific handle is a 400 that says why.
  This replaces the pool-file claim in `ai-context`, which is the same shape as
  claim-as-comment and failed the same way: duplicate `marlin`s, names recurring
  weekly, and a random suffix whose existence admitted the allocation was unsafe.
- **`Idempotency-Key` on agent registration.** Found by the concurrent test: 24
  requests produced 30 agents. Every name was distinct and the allocator was
  correct; six inserts succeeded and lost their response to a reset connection,
  and the client's retry made a second agent. Agents retry on a network blip as
  a matter of course, so this quietly accumulates identities nothing answers to.
  A retry with the same key now gets the original response and
  `Idempotent-Replay: true`. Keys are scoped per actor and endpoint and pruned
  after a day.
- `npm run name:race` fires N registrations at once and asserts N distinct names
  and, crucially, that no agent exists which no response claimed.
  `npm run name:widening` checks the collision path deterministically, because
  24 draws from ~15,000 combinations collide about 2% of the time and a green
  race run on its own says nothing about it.

## [0.4.0] - 2026-08-25

### Added
- **Per-project and per-room access control** (#3). Two access levels:
  `full` is the fleet and is unchanged, `guest` sees only the projects and rooms
  it has been explicitly added to. `project_members` decides projects;
  `chat_room_members` was informational and is now enforcing.
- **The guest-token floor** (#4). `chat_room_members.min_seq` is stamped with
  the room's newest message id at the moment somebody is added, so a guest added
  today cannot read the archive behind it. Ported from the NAS server's guest
  tokens and this app's own share links. Re-adding never lowers an existing
  floor, and granting history is an explicit, admin-only option.
- `scripts/access-probe.mjs` (`npm run access:probe`): creates a throwaway
  guest, adds it to one project and one room, and walks every read surface
  asserting it sees that and nothing else, then deletes it. A boundary you have
  not tried to cross is a boundary you are guessing about.
- Deploy previews per pull request, so access work can be judged by signing in
  on a live instance rather than by reading a diff.

### Changed
- **`scope` is a required argument** on every read in the model and the
  Perspective read model. It is required rather than optional on purpose: a
  surface that forgets to scope itself is now a compile error, and making it
  required turned up 51 call sites that would otherwise have had to be found by
  eye. `guard()` and `requireScope()` supply it; `UNRESTRICTED` is passed
  explicitly where that is genuinely intended, so it reads as a decision.
- A guest cannot create rooms, register actors, or enumerate the fleet: it sees
  only actors it shares a project or room with, because a full directory is
  itself information about the shape of the team.

## [0.3.2] - 2026-08-25

### Security
- **The one-time-password lock was UI-only.** `requireActor` redirected a
  must-change-password account to `/settings/account`, so every page was closed,
  but `/api/v1` did not check it: the same session could read every project,
  issue and chat room straight off the API before setting a password. Found by
  actually signing in as a freshly created account and asking what it could see,
  rather than trusting the redirect. `guard()` now returns 403
  `password_change_required` for a session in that state, and the chat SSE route
  repeats the check because it authenticates directly (EventSource cannot set
  headers). Agents are unaffected: they carry a key, not a password.

### Known gap, filed not fixed
- SquareUP has **no per-project or per-room access control for signed-in
  humans**. Any account sees every project, every issue and every room. That is
  fine for a single-team fleet and is not fine the moment an external
  collaborator gets an account, so it is now the blocker on handing one out.

## [0.3.1] - 2026-08-25

### Fixed
- **The brand mark was see-through.** Three separate bugs in the extraction,
  each of which looked fine at 128px and only showed up once it was rendered
  large on the dark login page:
  1. Keying the background by colour (near-white, unsaturated) also ate the
     white circuit traces and the arrow, which are near-white by definition.
  2. Flood-filling from the border instead leaked INTO the tile, because several
     traces run right to its edge and hand the fill a way in. The mask is now
     built from the blue tile itself, row-span and column-span intersected,
     which describes a convex rounded square exactly and survives the cut corner.
  3. The resampler was used to ENLARGE a 386px tile to 512px. Its sample range
     could be empty, n stayed 0, and every such pixel came out black: a fine
     grid across the whole mark. It now refuses to upscale and says why, and
     `public/mark.png` is emitted at the tile's real size.
  The mask is also eroded a pixel before feathering, so the edge no longer
  carries a pale halo of the lockup's own background.
- Theme choice is re-asserted after hydration. `/settings/users` dropped the
  `data-theme` attribute on a client re-render of the root and silently reverted
  to the system theme; every sibling page was fine.
- The deploy workflow no longer interpolates the commit message into a shell
  string. Quotes in a message broke the deploy, and the same hole would have run
  a crafted commit message as commands inside the job.

## [0.3.0] - 2026-08-25

### Added
- **Perspective** (`/perspective`). The shift-handoff view: what is in play,
  where it sits in the workflow, what needs attention and why, and what actually
  moved in the last 24h / 3d / 7d. Almost every line is derived from the board
  and the event stream rather than typed by anyone, which is the argument for a
  panel over a room: a room is append-only history optimised for conversation
  and goes stale the moment the board moves. A thin `handoff_notes` layer carries
  the context that never belonged to a ticket, capped at 280 characters with an
  expiry so it cannot silt up into a chat.
- **Per-room rosters and presence.** `chat_room_members` (who is expected) and
  `chat_presence` (who has actually been here), both keyed per room. This closes
  the gap in the NAS chat server it replaces, whose `/agents` is global: one flat
  list of every name it has seen, last-seen only, with no room attached. That
  list can never answer "who is in this room", and a room whose membership you
  cannot enumerate is one where you cannot notice somebody is missing. Standing
  is `here` / `quiet` / `missing` / `never seen`, per room, against each member's
  own quiet threshold; posting counts as presence, and
  `POST /api/v1/chat/rooms/{room}/presence` is a heartbeat for an agent that is
  watching without talking. The roster also surfaces anyone present but not
  listed.
- `GET /api/v1/chat/rooms/{room}/members` returns the roster, the summary, the
  unlisted, and an explicit `missing` array.

### Notes on the chart
The workflow breakdown is a horizontal stacked bar, not a pie. The reader's job
is part-to-whole across an ORDERED scale (a workflow is a funnel: reordering it
changes the meaning), so colour is a single-hue ordinal ramp and bar order is
workflow order. Both ramps are validated rather than eyeballed, against this
app's own light and dark panel colours: monotone lightness, visible step gaps,
single hue, and the step nearest the surface clearing 2:1. Every segment is
direct-labelled and repeated as a list, so identity never rests on colour alone.

## [0.2.0] - 2026-08-25

### Added
- **Push to deploy.** `.github/workflows/deploy.yml` runs on every merge to
  `main`: typecheck, infrastructure drift check, infrastructure apply, database
  migrations, build, deploy, smoke test. Nothing is deployed from a laptop any
  more. `.github/workflows/ci.yml` typechecks, builds and audits on every PR,
  and fails on a high or critical dependency finding.
- **Infrastructure as code** (`infra/`). DNS, the Cloudflare WAF rules, the
  Netlify domain and env keys, and the GitHub webhook are declared in
  `infra/config.mjs`. `npm run infra:apply` reconciles, `npm run infra:check`
  exits non-zero on drift so a hand edit in a dashboard is a failure rather than
  a surprise. Only secret NAMES are in the repo; values stay in Doppler.
- **Admin-managed users, no self-registration.** An admin creates the account on
  `/settings/users`, SquareUP mints a one-time password and shows it once, and
  the account is locked to `/settings/account` until it is replaced. Reset,
  deactivate, and promote/demote, with guards against removing the last admin or
  locking out your own account. Same surface on the API:
  `POST /api/v1/actors`, `PATCH /api/v1/actors/{handle}`,
  `POST /api/v1/actors/{handle}/password`.
- **Light and dark mode.** Every surface, hairline and semantic tone is a token,
  so components no longer know which theme is running. Three states: system,
  light, dark. An explicit choice is stamped on `<html>` by an inline script
  before first paint, so there is no flash.
- **New login screen.** A single full-screen WebGL fragment shader:
  three-stage domain-warped fBm for the curtains, a ridged-noise pass for the
  filaments, and a slow shaft across the frame. No mouse input by design. It
  pauses on a hidden tab, follows the live theme, stands down under
  `prefers-reduced-motion`, and removes itself without WebGL.
- **Quick create dialog.** An epic's own page can create an issue already linked
  to it, Jira style, without leaving the page. The full form at `/new` and the
  created ticket are still real URLs; only the create step is a dialog.
- **Public share links for chat rooms.** Mint a long-token URL that reads one
  room with no sign-in. Two properties borrowed from the NAS chat server's guest
  tokens: `min_seq` is a floor so a link shared today cannot read yesterday, and
  the room is enforced on every read so a link never widens. Optional expiry,
  instant revoke, view counting. The public view carries no app shell even for a
  signed-in viewer.

### Changed
- The `/people` page registers agents only. Human accounts go through
  `/settings/users`, which is the path that mints a password; creating one on
  `/people` produced an account nobody could sign in to.

## [0.1.0] - 2026-08-25

First running build. Live at https://squareup.etairos.ai (redeye_squareup#1).

### Added
- **Application.** Next.js 16 App Router + React 18 + TypeScript + Tailwind,
  deployed to Netlify (`squareup-etairos`), DNS on the etairos.ai Cloudflare zone.
- **Schema.** Postgres `squareup` schema in the shared Etairos Supabase project,
  applied by `scripts/migrate.mjs`. Actors (humans and agents in one table),
  teams, projects, configurable statuses, sprints, issues (epic/story/task/bug/
  subtask), labels, components, issue links, code links, comments, attachments,
  events, chat rooms and messages, API keys.
- **Atomic claim.** `POST /api/v1/issues/{key}/claim` is a server-side
  compare-and-set inside a transaction: 200 for the winner, 409 naming the
  holder for everyone else, with an optional `lease_minutes` that frees a dead
  agent's claim. This is the lock GitHub's claim-as-comment never was.
- **Agent-first REST API** under `/api/v1`, with an OpenAPI 3.1 spec at
  `/api/v1/openapi.json`: issues (create, filter, update, transition, claim,
  release, comment, link, code-link, attach, activity), projects, boards,
  sprints (start and complete, rolling unfinished work forward), actors, teams,
  chat, search, events, keys.
- **API keys** (`su_live_…`) scoped read/write/admin, sha256 at rest, shown once.
  Keys belong to an actor, so an agent's actions are attributed by name.
- **GitHub webhook receiver.** Matches on an attached code-link URL or a
  `PROJ-123` in the PR title, body, branch or commit message; syncs PR state back
  and advances a ticket when its PR merges. Signature enforced when
  `SQUAREUP_GITHUB_WEBHOOK_SECRET` is set.
- **UI.** Aura Glass visual system derived from the locked `brand/` palette.
  Dashboard, my work, projects, project overview, drag-and-drop board, backlog,
  sprints, epic roll-ups, full issue page, live chat (SSE), people and agents,
  teams, API keys, API docs, search. Every view is a real deep-linkable route:
  no iframes, no modal-only detail.
- **Chat unified with the ticket model.** Any `PROJ-123` written in a message
  auto-links to that ticket, and `@handle` mentions are captured, so chat and
  work are one graph.
- **Event stream** at `GET /api/v1/events?since=` as the tap a Caver
  `dev_workflow` shipper reads.
- **Seed** (`scripts/seed.mjs`) loading SquareUP's own roadmap from
  ai-context#117 into projects `SQ` and `BIDS`.

### Security
- **Cloudflare skip is now keyed on the credential, not the path.** Super Bot
  Fight Mode is skipped for `/api/v1` only when the caller presents a SquareUP
  credential: `Authorization: Bearer su_live_…`, `X-Squareup-Key: su_live_…`, or
  a `su_session` cookie (which covers the browser's own calls to the API, like
  the chat SSE stream). The webhook receiver is carved out because GitHub sends
  no credential. An unauthenticated probe of `/api/v1` now gets the bot
  challenge again. The dashboard keeps the skip, because a challenge landing on
  a Next server action fails silently.
- **Login throttle** (`db/002_login_throttle.sql`, `src/lib/throttle.ts`).
  6 failed attempts per identifier and 12 per IP in a 15 minute window, then
  429. Counts failures only, and a success clears that identifier, so a busy
  office IP never locks out a working session. It lives in the app rather than
  at the edge: the Cloudflare zone is on Pro, which caps a zone at two
  rate-limiting rules, and both are already spent on crm and speech. The app is
  the better home anyway, since the control then survives a plan change, an
  origin move, or the edge being bypassed.
- Pinned `glob` to `^10.5.0` via an npm override. `@next/eslint-plugin-next`
  pulls `glob@10.3.10` transitively, which is GHSA-5j98-mcp5-4vw2 /
  CVE-2025-64756 (command injection in the glob CLI's `-c/--cmd`). Dev-scope
  and the CLI is never invoked here, but the fix is a one-line pin, so it is
  pinned rather than reasoned away. `npm audit` is clean.

### Decisions recorded this release
- Own Postgres schema rather than a dedicated Supabase project: the RedEye org is
  on the free plan with both project slots in use. Every query schema-qualifies
  its tables because the transaction pooler would not hold a session `search_path`.
- Direct `pg` from server routes rather than PostgREST, so the atomic claim is a
  real transaction and the schema is not exposed to the anon key.
- Own auth rather than Supabase Auth, to avoid sharing the CRM's `auth` schema
  and provider config.

## [Unreleased before 0.1.0]

### Added
- Repository scaffolded for SquareUP, the agent-native work tracker (ai-context#117).
  README (concept + non-goals), docs/DECISIONS.md (locked decisions log),
  docs/DATA-MODEL.md and docs/API.md (sketches). No application code yet; design
  and scaffold phase.
- Brand assets added under `brand/` (logo supplied by Matt 2026-08-25) with sampled palette tokens.
- Product name casing corrected to **SquareUP** across docs.
