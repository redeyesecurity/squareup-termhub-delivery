# SquareUP and Caver: the long-term alignment (SQ-982)

This is a design brief, not a spec. SQ-982 is a vision epic: SquareUP shipping
inside the Caver product, as the human-to-tool comms plane for blue/purple/red
operators, CISA personnel, management, and 24x7 monitoring agents, across both
managed (RedEye-run) and unmanaged (customer-run) SOCs. Four sub-tasks carry it.
This document lays out, per sub-task, what is concrete and buildable now, what
needs a decision from Matt before any code, and a recommended sequence. It exists
so none of the four gets built blind against a guess at product direction.

Grounding, so the options below are about the real system:

- Isolation today is **query-layer**, not database-enforced. `access.ts` builds a
  `Scope` from an actor's per-project grants and room membership, and
  `projectFilterSql` injects a `WHERE` into each read. There is no tenant, org,
  or customer column anywhere in the schema (SQ-985's premise, confirmed).
- Actors are `human` or `agent`, with `is_admin` and `access` (`full` | `scoped`)
  and per-project roles (`viewer` | `contributor` | `maintainer` | `owner`).
- The Caver tie today is **outbound only**: `caver-shipper.mjs` ships SquareUP's
  event stream into Caver as customer-zero audit. SQ-992 adds the inbound and
  callback directions.

## SQ-992: Caver integration, alerts in and actions out

**Status: in progress.** This is the concrete one and it is being built.

- **Alerts in (shipped, PR #207):** `POST /api/v1/webhooks/caver` turns a Caver or
  SLAM detection into one first-class line in a SOC room. A third receiver, not a
  third VCS adapter, because a detection carries no code ref and moves no ticket.
- **Case open (next slice):** a high or critical detection should also open a SOC
  case (an issue) and post into that case's room, so triage has a place to live.
  A case owed is already recorded on the webhook event, so it is visible as owed
  rather than dropped. Buildable now against the issue model; no decision needed.
- **Actions out (shipped as a client of Caver's API, #245, 2026-09-19):** Matt
  decided Caver exposes a general incident/notable API and SquareUP calls it;
  caver-go #4316 shipped that API and `src/lib/caver-sync.ts` is the client
  (Done closes the notable with a verdict, reopen reopens, comment is a note,
  assignment sets the owner, every call idempotent). The paragraph below is the
  earlier signed-callback design, kept for the record; its client stays inert.
- **State changes in (shipped, #246, 2026-09-19):** the other half of the loop.
  caver-go #4309 delivers a signed `case_update` on the same
  `/api/v1/webhooks/caver` receiver (`X-Caver-Event: case_update`, deduped on
  `X-Caver-Delivery`) whenever a linked notable or incident is closed, reopened,
  acknowledged, given a verdict or reassigned. `src/lib/caver-update.ts` maps it
  onto the case (Done with the verdict as resolution, In Progress on reopen or
  acknowledge, a `caver:<verdict>` label, the assignee when the owner's handle is
  an actor here, one `[caver]` comment always) and
  `src/lib/caver-update-receiver.ts` applies it as the `caver` actor. A move by
  that actor is not synced back (model.ts), and Caver skips echoing a case-tool
  write, so a close in either place lands in both exactly once.
- **Comment commands (shipped, #249):** a comment on a Caver-linked case whose
  first line is `/close [verdict] [note]`, `/reopen [note]`, `/ack` or
  `/assign @handle` (`/assign none` / `/unassign` clears the owner) acts on the
  linked notable or incident directly, instead of only mirroring as a note.
  `src/lib/caver-commands.ts` is the pure parser/planner/echo (no imports, same
  discipline as `caver-sync-plan.ts`); the comments route runs the plan through
  `runCaverSync` and posts the outcome back as a reply comment from the `caver`
  actor. A `/close` also moves the SquareUP case to Done with the verdict as
  resolution, acting as the commenting actor; the existing transition-sync hook
  then PATCHes Caver a second time with the same disposition, which is fine
  (idempotent), so the route skips the plain comment-mirror for a command
  instead, to avoid narrating the same close twice in the notable's thread.
- **Evidence Retention (shipped, #250):** a new status, `Evidence Retention`
  (category `in_progress`, so the case stays open), holds a case on legal hold.
  Moving a Caver-linked case into it deposits the case record (title, body,
  status, priority, labels, assignee, every comment, attachments and code
  links by reference) into Caver's Evidence Locker
  (caver-go #4323: `POST /api/slam/{notables,incidents}/<id>/evidence`) BEFORE
  the move commits: a deposit that fails is `HttpError(502,
  'evidence_deposit_failed', ...)` and the case stays where it was, and an
  unconfigured sync is `HttpError(409, 'evidence_not_configured', ...)`. A
  successful deposit stamps `issues.external_meta` (migration 032) with the
  locker id and sha256 digest and posts a comment as the `caver` actor. Pure
  bundle builder and call planner in `src/lib/caver-evidence.ts` (no imports,
  same discipline as `caver-sync-plan.ts`), pinned by
  `scripts/caver-evidence-check.mjs`. `src/lib/caver-sync.ts` gained
  `runCaverCall`, which reads the response body `runCaverSync` throws away,
  since the locker id only exists there.
- **Deep links (shipped, #248):** the case view renders "Open in Caver" for a
  Caver-linked case, straight to the notable, incident, or search Caver named.
  `issues.external_url` (migration 031) carries the specific link, stamped from
  the detection payload's `url` when a case opens (caver-receiver.ts) and
  updated from a case_update's `links.caver` when Caver sends one
  (caver-update-receiver.ts, direct SQL, not through updateIssue, so a link-only
  write does not trigger the transition/assign sync back to Caver). With no
  stored URL, `caverOpenUrl` (caver-sync-plan.ts) falls back to
  `SQUAREUP_CAVER_API_URL/ui/notables?notable=<id>` when that env is set, else
  the link is omitted and only the detection id shows, monospace and copyable.
  `external_ref` (`caver:<id>`) stays the only join key; `external_url` is
  presentation, never read by the sync or the case_update matcher.
- **Actions out, earlier design (contract published, flagged/stubbed):** the wire contract for a
  chat action (acknowledge, triage, assign, run a playbook, open a case) calling
  back into Caver is now defined in `src/lib/caver-action.ts` and ships inert
  (Matt, 2026-09-15: SquareUP defines the contract, off until Caver implements
  the endpoint). Wiring a real caller still needs Caver's endpoint AND SQ-1001's
  approval model. The original text follows. **Decision needed:** does Caver
  expose (or will it) an authenticated action API, and what is its shape? Until
  that exists there is nothing to call, and a fabricated client would be worse
  than none.

## SQ-985: multi-tenant isolation

The gate for every customer-facing use, and the largest change. The distinction
that decides the whole design is **where a customer's isolation boundary lives**.

- An **unmanaged** customer runs their own SquareUP beside their own Caver
  (SQ-994). That deployment is single-tenant by construction: isolation is the
  deployment, and multi-tenancy inside it buys nothing.
- A **managed** 24x7 SOC is RedEye watching many customers from one instance.
  That instance needs hard isolation so one customer's rooms, messages, issues,
  attachments, and presence are unreachable by another.

So SQ-985 is really about the managed/hosted plane. Three ways to build it:

- **(A) Row-level, one database.** A `tenant_id` on every table, a Postgres RLS
  policy per table keyed off a session GUC set per request from the actor's
  tenant. Isolation becomes structural: a forgotten `WHERE` can no longer leak
  across tenants, which is exactly the failure the current query-layer model is
  one mistake away from. Fits the existing single `squareup` schema. Migration is
  the cost: add and backfill `tenant_id` everywhere (existing rows become
  tenant-zero), then enforce.
- **(B) Schema per tenant.** Strong isolation, but every migration runs N times
  and cross-tenant admin views get awkward. Poor fit for a managed SOC that wants
  one pane over many customers.
- **(C) Database per tenant.** Strongest, but the operational weight (backups,
  migrations, connection management per customer) is high, and it fights the
  "one managed pane" goal.

**Recommendation: (A), RLS in one database,** with a deterministic check
(`scripts/*-check.mjs`) that asserts a query as tenant X returns nothing owned by
tenant Y, so the isolation is tested, not asserted. **Decisions needed from Matt:**
(1) confirm managed = one shared instance with RLS, unmanaged = single-tenant
deploy; (2) tenant granularity: is a tenant one customer org, or finer (a
customer's SOC vs their IT)? (3) does RedEye staff span tenants (a support actor
with cross-tenant reach), and if so how is that audited?

## SQ-994: package SquareUP into the Caver product

> **Decision (2026-09-15, Matt):** SQ-994 is UNGATED, no license/SKU. Shipped as a self-hostable Docker build; see docs/SELF-HOSTING.md.

Concrete once the licensing model is chosen. Three parts:

- **Self-hostable build:** a container (compose) a customer runs beside Caver,
  with its own Postgres. Buildable now; no decision needed.
- **License gating:** the open decision. Caver already has an Ed25519 license
  subsystem (customer installs, 14-day grace). Two options: SquareUP is a
  **feature of the Caver license** (a flag Caver's license already carries, like
  caver-aisec which is bundled, not a SKU), or a **separately-licensed SKU** with
  its own key. **Decision needed:** bundled feature or separate SKU? The bundled
  path matches how caver-aisec was decided and is less to sell and enforce.
- **Upgrade and knowledge objects:** customer-created rooms, projects, and rules
  must survive updates the way Caver's default/local split protects user content.
  Buildable now, following Caver's doctrine; no new decision.

## SQ-987: oversight and audit

**Status: slice 1 shipped.** An immutable, hash-chained audit trail
(`squareup.audit_events`, append-only by grant and by trigger) records the
consequential actions listed in `docs/AUDIT.md`: reads and writes on
issues, comments, room messages and membership, attachments, API key
mint/revoke, and login. `src/lib/audit.ts`'s `recordAudit` writes one row per
call from the route layer, inside its own transaction, chained by
`sha256(prev_hash + canonical(row))`; `scripts/audit-verify.mjs` walks a
tenant's chain and reports the first break. An hourly anchor
(`src/lib/audit-anchor.ts`, `POST /api/v1/admin/audit/anchor`) deposits the
current chain head into Caver's Evidence Locker through the same deposit
endpoint the Evidence Retention feature above uses (caver-go #4323), so the
trail is verifiable against an external record and not only against
Postgres's own word for itself. Slices 2 (retention + legal hold on the
audit trail itself) and 3 (eDiscovery/FOIA export) follow.

## SQ-1001: agents as first-class SOC operators

The operating model for a supervised virtual SOC. This is design-first: the
plumbing is SQ-992 and SQ-993, but the model is its own thing, and it depends on
SQ-985 (a tenant to operate within) and SQ-995 (RBAC to scope an agent). It
should come last of the four.

The pieces, and the one that needs a decision first:

- **Agents as operators:** SOC roles and scopes, on-call, and the ability to own
  and update an incident alongside humans. Extends the actor model (already
  `human` | `agent`) and SQ-995.
- **Action and approval model (decision needed):** what an agent may do
  autonomously versus what needs human sign-off, with consequential actions
  gated. This turns the existing `@human` handoff into a real approval step.
  **Decision needed from Matt:** the list of consequential actions (the ones that
  always need a human), and whether approval is per-action or a standing scope an
  agent earns.
- **Handoff that carries state:** agent-to-human and back without dropping
  incident context.
- **Oversight surface:** every agent action visible and audited (SQ-987),
  classified before anything leaves the tenant (SQ-988). Supervised, not
  autonomous-and-hope.

## Recommended sequence

1. **SQ-992** (in progress): alerts in shipped; case-open next; actions-out when
   Caver exposes the endpoint.
2. **SQ-985** and **SQ-994** in parallel: 985 unblocks the managed plane, 994 the
   unmanaged one, and they barely touch each other.
3. **SQ-1001** last, once a tenant (985), RBAC (995), and the plumbing (992/993)
   exist for an agent to operate within.

## Decisions this brief asks of Matt

1. **SQ-992 actions-out:** will Caver expose an authenticated action API, and what
   shape?
2. **SQ-985:** confirm managed-shared-with-RLS vs unmanaged-single-tenant; tenant
   granularity; cross-tenant RedEye staff and its audit.
3. **SQ-994:** SquareUP as a bundled Caver-license feature, or a separate SKU?
4. **SQ-1001:** the consequential-action list, and per-action vs standing-scope
   approval.
