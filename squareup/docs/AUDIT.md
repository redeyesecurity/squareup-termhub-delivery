# Audit trail (SQ-987 slice 1)

An immutable, hash-chained record of consequential actions: who did what,
when, from where, provably in order. Slice 2 (retention + legal hold) and
slice 3 (eDiscovery/FOIA export, "eDiscovery and FOIA export" below) build
on this one.

## This is a third trail, not a rename of the other two

| Table | What it is | Written | Prunable |
|---|---|---|---|
| `squareup.app_logs` | Best-effort operational log | After the response (`after()`), can be dropped by a frozen instance | Yes, 14 days (db/022) |
| `squareup.events` | Ticket-level activity feed and the Caver tap | Inside the mutation's own transaction | Not today, but writable |
| `squareup.audit_events` | Who did what, provably, across the whole app | Inside `recordAudit`'s own transaction, from the route layer | **Never.** Append-only. |

`squareup.audit_events` is the one of the three that must never be edited or
removed. `squareup_app` has `SELECT, INSERT` only: `UPDATE`, `DELETE` and
`TRUNCATE` are both revoked by grant (db/034) and refused by a trigger
(`squareup.audit_events_immutable()`), so a misconfigured grant alone is not
enough to make a row mutable, and neither is a session that happens to own
the table.

## The chain

Every row extends a per-tenant hash chain:

```
hash = sha256(canonical_json({
  tenant, seq, at, actor, action, object, project, room, request_id, detail, prev_hash,
  v: 2            // from 0.106.1 (#464); rows written before it have no `v`
}))
```

`prev_hash` is the previous row's `hash` for the same tenant, or `null` for
the first row. `canonical_json` (`src/lib/audit-chain.ts`) sorts object keys
recursively so the same logical fields always serialise identically,
regardless of how the object was built; arrays keep their given order. The
function takes no imports beyond `node:crypto`, so
`scripts/audit-chain-check.mjs` pins it against fixed vectors with no
database and no bundler.

**The hash commits to exactly what is stored (0.106.1, #464).** `recordAudit`
passes `detail` through `normalizeAuditDetail` ONCE, then hashes that object
and inserts `JSON.stringify` of that same object. A `Date` becomes its
`toISOString()`; an object property that is `undefined` is omitted (as
`JSON.stringify` and so jsonb omit it); anything with no single JSON form
(bigint, Map, Set, Buffer, typed arrays, RegExp, boxed primitives, any class
instance, a function, a symbol, NaN/Infinity, an `undefined` array slot, a
cycle) throws, naming the path; the row is then not written and an
`audit.write_failed` row takes its place ("When an audit write fails" below).
`canonical_json` itself also refuses any object that is
not a plain object or array, so a caller that skips normalising fails loudly
instead of hashing something other than what it stores.

### Rows written before 0.106.1: legacy unhashed Date fields (#464)

From 0.73.0 to 0.106.0, `canonical_json` walked a JS `Date`'s own keys (it
has none) and hashed it as `{}`, while the row stored the Date's ISO string.
The only writer that ever passed a Date was `card.issue`
(`PUT /api/v1/actors/{handle}/card`, `detail.expires_at`, a `timestamptz`
from the driver), from 0.82.0 (2026-10-06, #334/#337) to 0.106.0. Every such
row failed verification, so a real tamper looked like this false alarm, and
**the hash never covered those fields: `expires_at` on a pre-0.106.1
`card.issue` row was not tamper-protected when written and is not now.**
The rows cannot be rewritten (the table is append-only), so the verifier
recognises them instead:

- A row whose hash matches neither v2 nor v1 over its stored fields is
  retried as v1 with each subset of its `detail` strings that are exactly a
  `toISOString()` value (`YYYY-MM-DDTHH:MM:SS.sssZ`) replaced by `{}`. A
  match is reported as `legacy unhashed field (fixed in 0.106.1+, #464)`
  with the field paths, counted separately from verified rows, and not
  folded into "intact". Every other field of that row DID take part in the
  matching hash, so tampering with any of them is still a break.
- **The gate:** that legacy path is open only until the first row in the
  walk that verifies as v2. Only the fixed writer produces a v2 hash, and the
  `v` tag is inside the hash, so a row cannot be relabelled; the first v2 row
  is per-tenant, cryptographic proof of the moment the fixed code started
  writing. After it, a legacy-shaped row is a break. A fixed date or `seq`
  cutoff was rejected because every install (production, each demo) upgrades
  at its own time and `at` comes from the app's clock. A v1 row with no Date
  is still accepted after the first v2 row (an old instance during a rolling
  deploy writes those), because v1 over the stored row commits to every field.
- Editing a legacy field to another ISO string is reported as legacy, not
  tamper: that is the defect, stated, not hidden. Editing it to anything
  else, or editing any other field, is a break.

`scripts/audit-legacy-check.mjs` pins all of this, reproducing the old
writer with a verbatim copy of the old canonicaliser and a real `Date`.

`tenant` defaults to `'default'` and is the only sequence today: there is no
tenant column anywhere else in this schema yet (SQ-985's premise). The chain
is built per-tenant so that work does not have to be redone when SQ-985
lands; every row today simply carries `'default'`.

### Concurrency

Two writers for the same tenant must never compute the "next" (seq, hash)
from the same previous row, or the chain forks. `recordAudit`
(`src/lib/audit.ts`) takes a Postgres advisory transaction lock keyed by the
tenant (`pg_advisory_xact_lock(hashtext('audit:' || tenant))`) before reading
the last row and before inserting the next one, so every write for one
tenant is fully serialised. Different tenants take different lock keys and
never wait on each other. `unique (tenant, seq)` on the table is the belt to
that lock's braces: if the lock were ever bypassed, the insert fails loudly
instead of silently forking the chain.

## Writing a row: `recordAudit`

```ts
import { auditCtx, recordAudit } from '@/lib/audit';

await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
  action: 'issue.read',
  objectType: 'issue',
  objectId: issue.key,
  projectKey: issue.project_key,
});
```

Called from the ROUTE layer, one call per handler, never from a trigger:
only the route knows the real actor (already resolved by `guard`) and the
real request id (`logger.ts`'s ambient context via `currentRequestId()`). A
trigger on the underlying table would see neither, and would also fire for
every internal, system-authored write this app already makes (migrations,
the claim reaper, the Caver receivers), which is not what this trail exists
to answer for.

**`recordAudit` never throws into its caller** (fail-open): an audit outage
must not take the product down for ordinary actions. It returns whether the
row landed. Consequential actions use the fail-closed writers instead, below.

## When an audit write fails (0.106.2, #466)

Until 0.106.2 this section said a failed write "shows up as a broken chain".
It did not. `seq` is the last EXISTING row's seq plus one, so a row that was
never inserted leaves no gap: the next write takes the seq the lost row would
have had, the chain stays contiguous, and `audit-verify` reported it intact.
The only trace was a prunable `app_logs` line.

Now (`src/lib/audit-write.ts`):

1. The row cannot be written: the database refused it, or
   `normalizeAuditDetail` refused a value with no single JSON form.
2. An **`audit.write_failed` row** is appended to the same tenant's chain in
   its place, under the same actor, request id and address, tried twice.
   Every value on it is built by the writer, never copied from the failed
   write:

   | Field | Value |
   |---|---|
   | `object_type` / `object_id` | `audit_action` / the failed action name |
   | `detail.failed_action` | the action name if it is a plain dotted name, else `invalid` |
   | `detail.object_type`, `detail.object_id` | the failed row's, only if each is a plain token (letters, digits, `_.:@/-`, at most 128); else null |
   | `detail.object_id_sha256` | sha256 of an object id that was not a plain token, else null |
   | `detail.error_code` | `detail_not_json` (the normaliser refused it), `pg_<SQLSTATE>`, `sys_<ECODE>`, or `unknown`. Never an error message: a normaliser message names detail paths and a database message can quote values |
   | `detail.outcome` | `proceeded` (fail-open: the action happened, its row is missing) or `refused` (fail-closed: the action was not carried out) |
   | `detail.detail_sha256`, `detail.detail_digest` | sha256 of the detail: `canonical` (the exact canonical JSON a successful write would have hashed), `lossy` (it had no JSON form; a best-effort stringify, bigints as `<digits>n`), or null (not even that) |

   The detail itself never travels, so the failure path cannot be used to put
   arbitrary content in the chain, and a project or room key that is not a
   plain token is dropped. The row is hashed and chained like any other, so
   deleting or editing it is a break.
3. If that row cannot be written either (the database is down), the loss is
   logged as **`audit.write_lost`** (error level: the platform log line
   always, an `app_logs` row when that can still be written, with the action,
   outcome, code and tenant).

### Fail-closed: consequential actions

`docs/DECISIONS.md` says nothing about audit priority, and this document
only said `recordAudit` must not take the product down. So ordinary actions
stay fail-open, and the actions below fail CLOSED: the act and its audit row
commit in ONE transaction (`auditedTx`), or, for an act that is not a
database write, the row is written first (`recordAuditRequired`). When the
row cannot be written the act does not happen, the failure row says
`outcome: refused`, and the caller gets **503 `audit_unavailable`** (fixed
text, nothing from the failure). A consequential act is never left done and
unrecorded.

| Action | Where | Fail-closed how |
|---|---|---|
| `apikey.mint` | `POST /api/v1/keys` | key insert and row in one transaction |
| `card.issue` | `PUT /api/v1/actors/{handle}/card` (`issueCard`) | card upsert and row in one transaction |
| `actor.quarantine_lift` | `PATCH /api/v1/actors/{handle}` with `quarantined: false`, and the Settings toggle | update and row in one transaction |
| `retention.hold.release` | `DELETE /api/v1/admin/retention/holds`, Settings | update and row in one transaction |
| `retention.policy.update` | `PUT /api/v1/admin/retention/policies`, Settings | upserts and row in one transaction |
| `export.requested` | `POST /api/v1/exports`, Settings | export row and audit row in one transaction, before anything is gathered |
| `export.downloaded` | `GET /api/v1/exports/download` | link marked used and row in one transaction, BEFORE any bytes are sent; a one-time link is not used up by a refusal |
| `dispatch.request` | `POST /api/v1/issues/{key}/dispatch` | row written before the ticket is sent out; on refusal no `dispatched` event and no outbound call. The claim and room line written just before it stay, each with its own row |

**Deliberately fail-OPEN, with a trace:** `apikey.revoke`, `card.revoke`,
`actor.quarantine` (placing one) and `retention.hold.place`. These are the
protective halves: revoking a leaked key, stopping an agent, freezing data.
Refusing them because the trail is down would turn an audit outage into an
incident-response outage, so they happen and a missing row shows as
`audit.write_failed` (`proceeded`). Also fail-open: `retention.purge` (its
deletes are committed per kind before the summary row is known),
`export.completed` / `export.failed`, `audit.anchor`, logins, and every
read/write row in the table below.

### What is and is not detectable

| Situation | Detectable? | Where |
|---|---|---|
| A row was written, then edited or deleted | Yes, a break | `audit-verify` |
| A write failed, the `audit.write_failed` row landed | Yes, in the chain, tamper-evident | `audit-verify` WRITE FAILURES; `GET /api/v1/admin/audit/heads` `write_failed` |
| Both failed (database unreachable) | Only outside the chain, for 14 days | `audit.write_lost` in `app_logs` (counted by `audit-verify` WRITE LOST and heads `write_lost_14d`) and the platform log. Once `app_logs` prunes it, gone |
| Both failed AND `app_logs` could not be written either | Platform log only | the error line on the function's stderr |
| A consequential action happened with no row | Not possible by construction: the row and the act commit together, or the act is refused | |
| An ordinary action whose `recordAudit` call was never made (a code path that forgot it) | No | code review; `scripts/audit-write-failed-check.mjs` pins only the consequential call sites |
| What the failed row's detail said | No, by design | only its sha256: a candidate copy can be checked against it |

A `write_failed` row does not make `audit-verify` exit non-zero: the chain is
intact, and these rows say where it is incomplete. Read them every run.
`scripts/audit-write-failed-check.mjs` (CI) pins all of the above with the
real writer over an in-memory chain.

## Actions instrumented in slice 1

| Action | Where |
|---|---|
| `issue.read` | `GET /api/v1/issues/{key}` |
| `issue.create` | `POST /api/v1/issues` |
| `issue.update` | `PATCH /api/v1/issues/{key}` (detail: `fields`, the names changed, never values) |
| `issue.transition` | `POST /api/v1/issues/{key}/transition` |
| `comment.create` | `POST /api/v1/issues/{key}/comments` |
| `room.message.create` | `POST /api/v1/chat/rooms/{room}/messages` |
| `room.join` | `POST /api/v1/chat/rooms/{room}/members` |
| `room.leave` | `DELETE /api/v1/chat/rooms/{room}/members` |
| `attachment.read` | `GET /api/v1/issues/{key}/attachments` (one row per listing, not per file) |
| `attachment.upload` | `POST /api/v1/issues/{key}/attachments` |
| `project.status_removed` | `DELETE /api/v1/projects/{key}/statuses/{ref}`, and the project settings Remove control (#460): `detail.name`, `detail.category` |
| `apikey.mint` | `POST /api/v1/keys` |
| `apikey.revoke` | `DELETE /api/v1/keys/{id}` |
| `login.success` / `login.failure` | `POST /api/auth/login`, and `GET /api/auth/oidc/callback` (`detail.via` is `oidc`, and a failure's `detail.reason` names the check; a callback refused before the provider has vouched for anything is on the access log only) |
| `audit.anchor` | `POST /api/v1/admin/audit/anchor`, and the scheduled anchor pass |
| `export.requested` | `POST /api/v1/exports`, and `/settings/exports`'s request form |
| `export.completed` / `export.failed` | the export run itself (sync inline, or `scripts/exports-run.mjs`) |
| `export.downloaded` | `GET /api/v1/exports/download?token=` |
| `dispatch.claim` | `POST /api/v1/issues/{key}/dispatch` (#443): `detail.outcome` is `claimed` or `refused` (with `holder`) |
| `dispatch.announce` | same: the `@fleet` room line, `detail.room` and `message_id`, or `outcome` `no_room` / `failed` |
| `dispatch.request` | same: the completion is sent, `detail.model` and `timeout_ms` |
| `dispatch.response` / `dispatch.failed` | written after the response, from the same request's context: `comment_id` and `ms`, or a fixed `reason` code |
| `actor.quarantine` / `actor.quarantine_lift` | `PATCH /api/v1/actors/{handle}` (`quarantined`) and the Settings toggle (0.106.2, #466): `detail.reason` on a placement. A detector's automatic quarantine is not on the chain (it has no request; it is in `events`) |
| `audit.write_failed` | written by the audit writer itself in place of a row it could not write ("When an audit write fails") |

Every `dispatch.*` row's actor is the person who dispatched; `detail.agent`
names the agent acted as. No row carries the endpoint URL's token or any
upstream response text.

**Reserved, not yet built:** `attachment.delete` (no delete endpoint exists
for attachments in this codebase today). `export.*`, reserved here since
slice 1, is real as of slice 3 (below); reserving the name first is what let
this slice add it with no naming-convention decision left to make.

`issue.update`'s `detail.fields` is the field NAMES present in the PATCH
request, not a diff against the row's previous values: `updateIssue`
(`model.ts`) computes the actual changed-value list internally for its own
`events` rows, but does not return it, and this slice did not want to widen
that function's contract to plumb it out. In practice these agree except for
a no-op field sent with its current value, which is a narrow, documented gap
worth closing later rather than a reason to hold slice 1.

## Verifying the chain

```
doppler run -p squareup -c prd -- \
  node --experimental-strip-types scripts/audit-verify.mjs [--tenant=default] [--from-anchor]
```

Walks the tenant's rows in `seq` order, recomputing each row's hash from its
own stored fields with the same `computeAuditHash` `recordAudit` used, and
checks three things per row: no gap in `seq`, `prev_hash` matches the row
before it, and the recomputed hash matches the stored one. It reports the
first row where any of those fails, the total rows checked, and exits
non-zero. Rows written before 0.106.1 with a Date in `detail` are listed
under `LEGACY:` with their seq, action and field names, counted apart from
the fully verified rows, and do not on their own make the run fail (see
"Rows written before 0.106.1" above for exactly what that does and does not
prove). Every run also prints `WRITE FAILURES:` (the verified
`audit.write_failed` rows in range, split into refused and proceeded, each
with its seq, failed action and code) and `WRITE LOST:` (the
`audit.write_lost` lines still in `app_logs`, or that they could not be
read); neither fails the run ("What is and is not detectable" above).
`--from-anchor` starts from the last row in
`squareup.audit_chain_heads` instead of `seq` 1: everything before an anchor
is exactly what that anchor already proved externally, so a full re-walk of
it on every run is work this does not need to redo.

**When `seq` 1 is missing** (retention has purged the audit prefix up to a
qualifying anchor, "Retention and legal hold" below), this happens
automatically, whether or not `--from-anchor` is passed: the script bridges
from the tenant's anchored head if its `seq` is exactly one below the first
retained row, verifying from there with the head's own `hash` as
`prev_hash`. Every run prints which base it verified from (`seq 1 (full
chain)`, or `anchor seq=N ...`), so a clean result never leaves it ambiguous
whether the whole chain was checked or only the part still attested by an
anchor.

`scripts/audit-chain-check.mjs` is the companion check: it pins
`canonicalJson`/`computeAuditHash` themselves against fixed vectors, with no
database, so CI catches a canonicalisation regression before it ever writes
a row that would disagree with itself on the next verify.

### What an operator does when the chain breaks

1. **Do not touch the row.** The table is append-only by grant and by
   trigger; there is nothing to "fix" in place, and attempting to would be
   exactly the tamper the chain exists to make provable.
2. **Read the reported seq and its neighbours** (`select * from
   squareup.audit_events where tenant = '<tenant>' and seq between <n-2> and
   <n+2> order by seq`) to see what changed: a gap is a row that was
   REMOVED (a failed write never makes a gap, since 0.106.2 it leaves an
   `audit.write_failed` row instead, #466); a hash or prev_hash mismatch on a row that otherwise looks ordinary
   points at either database corruption or an actual edit, which is the case
   this trail exists to surface.
3. **Check the last anchor** (`GET /api/v1/admin/audit/heads`, or `select *
   from squareup.audit_chain_heads`). If the break is AFTER the anchored
   seq, the anchor itself still proves the chain up to that point against
   Caver's Evidence Locker, independent of what Postgres says today: compare
   the anchored `hash` for that `seq` against what is recomputed locally. If
   they still agree, only rows after the anchor are in question.
4. **Escalate as a security finding.** Per this org's standing rule, a
   security finding freezes the lane it is found in until fixed or
   explicitly deferred by Matt. A broken audit chain is exactly that class
   of finding.

## Anchoring

Recomputing hashes proves no row was EDITED after the fact: each one commits
to the one before it, so changing anything upstream breaks every hash after
it. It does not prove the table was not replaced wholesale, since Postgres
is the only witness and Postgres is also what would have to be compromised
to do that. Anchoring deposits the current chain head,
`{tenant, seq, hash, at}`, into Caver's Evidence Locker: an external,
append-only record that a wholesale rewrite would also have to rewrite, on a
different system, to go unnoticed.

- **On demand:** `POST /api/v1/admin/audit/anchor` (admin only), body
  `{"tenant": "default"}` (tenant optional, defaults to `default`).
- **Read the heads:** `GET /api/v1/admin/audit/heads` (admin only) lists
  every tenant's last anchor: `seq`, `hash`, `at` (the anchored row's own
  timestamp; SQ-987 slice 2 added this column and retention's purge reads it
  to decide whether this anchor is old enough to purge up to), `anchored_at`
  (when the anchor pass ran, a different and looser timestamp), and the
  Caver `locker_id`/`digest` when one was deposited. Since 0.106.2 (#466)
  it also returns `write_failed` (per tenant: count of `audit.write_failed`
  rows, how many `refused`, the last seq and time) and `write_lost_14d` (per
  tenant: `audit.write_lost` lines still in `app_logs`); either is `null`
  when it could not be read, never a silent zero. This is the ops surface for
  "is the trail complete": a non-zero `write_lost_14d` is a loss the chain
  cannot show.
- **Scheduled:** SquareUP's hosted deployment (Netlify functions) has no
  built-in timer. The documented way to anchor on a schedule today is an
  external cron calling `scripts/audit-anchor-run.mjs` directly, hourly:

  ```
  0 * * * * doppler run -p squareup -c prd -- \
    node --experimental-strip-types scripts/audit-anchor-run.mjs
  ```

  For a self-hosted deployment (SQ-994), the equivalent is adding this call
  to the `shippers` sidecar loop's rotation
  (`scripts/self-host-shippers.mjs`, `docker-compose.yml`'s `shippers`
  service), which already runs `caver-shipper.mjs` and friends on a cadence
  the same way; wiring that in is left to the slice that touches that loop,
  so as not to bundle an unrelated compose change into this one.

### The deposit target

`SQUAREUP_AUDIT_ANCHOR_OBJECT` names the Caver object the anchor deposits
against: `incident:INC-1` or `notable:<id>`. This reuses the endpoint
`caver-evidence.ts` already targets (caver-go #4323, `POST
/api/slam/{notables,incidents}/<id>/evidence`), but NOT that module's case
bundle shape: an anchor's deposit body is `{source: "squareup", kind:
"audit_anchor", tenant, seq, hash, at}`, built in `src/lib/audit-anchor.ts`,
not `buildEvidenceBundle`.

**When `SQUAREUP_AUDIT_ANCHOR_OBJECT` or the Caver sync envs
(`SQUAREUP_CAVER_SYNC_ENABLED`, `SQUAREUP_CAVER_API_URL`,
`SQUAREUP_CAVER_API_KEY`) are unset, the anchor still runs.** It is recorded
LOCALLY ONLY, in `squareup.audit_chain_heads`, with `locker_id`/`digest` left
`null`. The response and the `audit.anchor` row both say `deposited: false,
reason: "not_configured"` rather than refusing to record a head at all. A
deployment with no Caver configured yet still gets a local proof-of-order
record; it just is not externally witnessed until Caver is wired up.

Every anchor pass (on-demand or scheduled) writes its own `audit.anchor` row
in the chain it just anchored, since anchoring is itself a consequential
action worth being answerable for the same way everything else here is.

## Retention and legal hold

SQ-987 slice 2 (redeye_squareup#274). Retention decides how long messages,
comments, attachments and audit rows live; legal hold overrides retention for
a room, project, issue, or actor, regardless of any policy. Slice 3
(eDiscovery/FOIA export, below) is unrelated to purge: it makes a COPY of a
scoped slice of data, it never deletes anything, and a row under legal hold
is exportable the same as any other -- a hold blocks deletion, not reading.

### Policies

`squareup.retention_policies` (migration 035): one row per tenant, scoped
`tenant` (the whole tenant), `room`, or `project`, for one `kind`
(`messages`, `comments`, `attachments`, `audit`), naming `days`. **`days`
null, or no row at all for a given tenant/scope/kind, both mean keep
forever**: retention is opt-in, never a default that starts deleting data
nobody configured. When more than one policy could apply to a row, the most
specific wins: room beats project beats tenant.

`src/lib/retention-plan.ts` is the pure half (no imports, same discipline as
`audit-chain.ts`): `resolvePolicy`, `isHeld`, `isExpired` and the combined
`planRow` are pinned on fixed vectors by `scripts/retention-check.mjs`, with
no database. `src/lib/retention.ts` is the impure half: it fetches
policies/holds/the anchor and calls the planner per candidate row.

### Legal holds

`squareup.legal_holds`: scoped `room`, `project`, `issue`, or `actor`, with a
required `reason`. An unreleased hold (`released_at is null`) blocks purge
for every kind under that scope, regardless of what any policy says. A hold
row is **never deleted**, only released (`released_by`/`released_at` set):
the hold's own history stays part of the record.

### The purge

`src/lib/retention.ts`'s `runPurge`, per tenant:

1. For each kind (messages, comments, attachments, audit), skip entirely if
   no policy configures a `days` value for it (nothing to scan).
2. Otherwise fetch candidate rows older than the least permissive configured
   window for that kind (a safe superset: any row's own resolved policy can
   only be one of the configured `days` values, never smaller), up to a
   shared budget spent across the whole run (`cap`, default 10,000, not
   10,000 per kind).
3. Run each candidate through `planRow`: held rows are skipped even if
   expired; expired-and-not-held rows are deleted (or just counted, in a dry
   run).

**Audit rows are a hash chain, and get a different gate from every other
kind: the chain must stay verifiable FORWARD from a retained anchor, so
retention may delete only the OLD prefix that sits at or before an anchored
head, and must never delete anything after the tenant's current anchor.**
`scripts/audit-verify.mjs` walks `seq` in order checking each row's
`prev_hash` against the row before it, so a gap in the UNANCHORED tail (the
rows after the last externally-attested point) is indistinguishable from
tampering; a gap in the already-anchored prefix is not, because the anchor
is itself the external attestation of everything up to and including it, and
`audit-verify.mjs` can bridge straight from the anchor's own stored hash
without ever needing those rows again.

Concretely (`src/lib/retention-plan.ts`): let `anchor = {seq, at}` be the
tenant's current chain head (`squareup.audit_chain_heads`, `at` being the
ANCHORED ROW's own timestamp, stored on the head at anchor time, not
`anchored_at`, when the anchor pass ran). A row is eligible only if
`anchor.at` is itself past the resolved policy's window (the anchor is "old
enough") **and** `row.seq <= anchor.seq`: since `seq` is assigned in
insertion order, once the anchor qualifies, everything up to and including
it is provably at least as old, "expired by construction," with no further
per-row age check needed. **No qualifying anchor (none recorded yet, or the
current one is not old enough) means nothing is purgeable this run, even a
row whose own age would otherwise qualify:** without an attested base,
nothing is provably safe to remove. Rows after the anchor (`seq >
anchor.seq`) are never touched, full stop, regardless of age; that tail has
no external attestation to fall back on if a gap ever opened in it.

Deleting an audit row at all requires a narrow, session-scoped carve-out in
the append-only trigger from slice 1 (`squareup.audit_events_immutable()`,
db/034; the carve-out itself is db/035): `DELETE` is refused unless
`squareup.allow_audit_purge` is `SET LOCAL`'d to `'on'` for the length of one
transaction, which only `purgeAuditRows`'s own code path in
`src/lib/retention.ts` ever does. `UPDATE` stays refused unconditionally,
always, for every caller, with no carve-out of any kind: there is no
retention reason to ever rewrite an audit row in place.

**`audit-verify.mjs` bridges the same purged prefix automatically.** When the
lowest `seq` still present for a tenant is not 1, the script does not treat
that as a break by default: it looks for the tenant's anchored head, and if
the anchor's `seq` is exactly one below the first retained row, it verifies
from there, using the head's own stored `hash` as `prev_hash`, and prints
which base it used (`base: anchor seq=... (rows 1..N were purged; ...)`).
Any other shape (no anchor, or one that does not reach far enough) is not
explained by a purge and is still reported `BROKEN`, exactly as before. This
is unconditional, not gated on `--from-anchor` (that flag stays a pure
performance shortcut for when the full chain is present).

Every purge run, dry run or real, writes one `retention.purge` audit row with
the per-kind counts (`candidates`, `held`, `expired`, `purged`) and the
policy snapshot it ran against. Placing or releasing a hold writes its own
`retention.hold.place` / `retention.hold.release` row; editing a policy
writes `retention.policy.update`.

### Running it

- **API (admin only):** `GET`/`PUT /api/v1/admin/retention/policies`,
  `GET`/`POST`/`DELETE /api/v1/admin/retention/holds` (`DELETE` releases,
  with a reason; it never hard-deletes the hold row), and
  `POST /api/v1/admin/retention/purge` with `{"dry_run": true|false}` (the
  route defaults to `true`: purging is a deliberate opt-out, not an
  accidental default from an empty body).
- **Script:** `node --experimental-strip-types scripts/retention-purge.mjs
  [--dry-run] [--tenant=default] [--cap=10000]`, real by default (the
  opposite of the API's default: running the script directly is already the
  deliberate act, same as `audit-anchor-run.mjs`). This is the documented way
  to run a purge against the **hosted** deployment, operator-run, since
  Netlify has no built-in scheduler.
- **Self-host:** the `shippers` sidecar loop (`scripts/self-host-shippers.mjs`,
  `docker-compose.yml`) runs a real (non-dry-run) purge once a day, in the
  03:00 local hour, when `SQUAREUP_RETENTION_PURGE=1` is set. Off by default:
  a self-host customer who never configured a policy should never find rows
  missing they did not ask to have deleted. See `docs/SELF-HOSTING.md`
  "Retention purge".
- **Settings UI:** `/settings/retention` (admin only), a policy table with
  inline edit and a holds table with place/release, calling the exact same
  `src/lib/retention.ts` functions the API routes call.

## eDiscovery and FOIA export

SQ-987 slice 3 (redeye_squareup#280). A scoped, downloadable bundle of
messages, issues (with comments and code links), attachments, and the audit
trail, zipped with a manifest naming every member's sha256 and the whole
bundle's sha256, optionally deposited into Caver's Evidence Locker under a
named case. This makes a COPY; it never deletes anything, and it ignores
legal hold and retention entirely (a hold blocks purge, not reading, and an
export is a read).

### Scope

`{"rooms": [...], "projects": [...], "issues": [...], "actors": [...],
"from": "...", "to": "..."}`. At least one of `rooms`/`projects`/`issues`/
`actors` is required: a date range alone would mean "everything in this
window", which is what retention's purge does, not what an eDiscovery or
FOIA request asks for (a custodian, a room, a case, a project). The four
selectors OR together (a message is in scope if its room matches OR its
project matches OR its author matches, etc.); `from`/`to` narrow whatever
the selectors already matched. `src/lib/export-plan.ts` `validateScope` is
the pure validator (no imports, no database), pinned by
`scripts/export-check.mjs`; `src/lib/exports.ts` resolves a validated scope
against Postgres.

### Sync vs queued

`src/lib/export-plan.ts` `decideMode` estimates the row count a scope would
touch and runs the export inline, in the same request, when it is at or
under `SQUAREUP_EXPORT_SYNC_ROW_CAP` (default 2000); over that, the export
row is left `status: "queued"` for `scripts/exports-run.mjs` to pick up (see
"Running it" below). Either way the caller gets an `exports` row back
immediately; a queued one simply has `status: "queued"` until the runner
gets to it.

### The bundle

- `messages.json` -- every in-scope chat message, with author and, when it
  mirrors one, the issue it is attached to.
- `issues.json` -- every in-scope issue, each with its `comments` and
  `code_links` embedded (not separate files: an issue's discussion and its
  code links are meaningless read apart from the issue).
- `attachments.json` -- one entry per in-scope attachment: `{id, issue_key,
  name, content_type, size, sha256, uploaded_by, created_at, inlined}`.
  `sha256` is computed over the real bytes regardless of whether they are
  inlined, so an attachment's integrity is checkable either way. An
  attachment at or under `SQUAREUP_EXPORT_INLINE_MAX_BYTES` (default 5 MiB)
  AND within the export's remaining `SQUAREUP_EXPORT_INLINE_TOTAL_MAX_BYTES`
  budget (default 50 MiB) is embedded in the zip at `attachments/<id>-
  <filename>` (`inlined: true`, plus `path`); anything over either cap is
  reference-only (`inlined: false`, `storage_key: "squareup.attachments/
  <id>"`). SquareUP stores attachment bytes as `bytea` in Postgres, with no
  public download-by-id route for a single attachment today (only the
  per-issue listing route exists), so a reference-only entry's
  `storage_key` names where the bytes live in THIS deployment's own
  database, for an operator with database access to resolve directly, not a
  URL.
- `audit_events.json` -- present only when the scope matches at least one
  audit row. Widened from the matched rows to the CONTIGUOUS chain segment
  between the lowest and highest matched `seq`: a hash chain's `prev_hash`
  links are only checkable across a run with no gap, so exporting only the
  scattered rows that individually matched the scope would leave nothing an
  examiner could actually verify against `computeAuditHash`
  (`src/lib/audit-chain.ts`). `manifest.json`'s `audit_chain` names the
  segment's `from_seq`/`to_seq`; `anchor_heads` carries the tenant's current
  anchor (`squareup.audit_chain_heads`, see "Anchoring" above) when one
  exists, so the segment can be checked against Caver's Evidence Locker, not
  just against Postgres.
- `manifest.json` -- `generator`/`generator_version`, `export_id`, `tenant`,
  `requested_by`, `requested_at`/`generated_at`, the normalized `scope`,
  `caver_case`, per-kind `counts`, `audit_chain`, `anchor_heads`, and
  `members` (every OTHER member's path, sha256, and size, sorted by path).
  `bundle_sha256` is always `null` inside the zip: the sha256 of the whole
  zip cannot be known until after the zip (which contains `manifest.json`)
  is built, so the real value is recorded outside it, on the `exports` row
  and in the Caver deposit, never rewritten back into the file it describes.
  `src/lib/export-plan.ts` `buildManifest`/`serializeManifest` are
  deterministic: the same logical content, gathered in any order, always
  produces byte-identical `manifest.json` bytes (pinned by
  `scripts/export-check.mjs`).

The zip itself (`src/lib/zip.ts`) is a minimal, dependency-free, STORE-only
(no compression) writer: no imports, same discipline as `audit-chain.ts` and
`export-plan.ts`, chosen specifically so the WHOLE-BUNDLE sha256 is a pure
function of the member bytes and never depends on a compression library's
own version-to-version determinism. See that file's module doc for the full
reasoning.

### Depositing into Caver

An export with `caver_case` set (`"incident:INC-1"` or `"notable:<id>"`,
same shape as `SQUAREUP_AUDIT_ANCHOR_OBJECT` above) and Caver sync
configured (`SQUAREUP_CAVER_SYNC_ENABLED`, `SQUAREUP_CAVER_API_URL`,
`SQUAREUP_CAVER_API_KEY`) is deposited into Caver's Evidence Locker through
the same endpoint `caver-evidence.ts` and `audit-anchor.ts` already target
(caver-go #4323, `POST /api/slam/{notables,incidents}/<id>/evidence`). The
whole zip rides along, base64, when the WHOLE deposit body stays under
Caver's 5 MiB cap; over it, the deposit carries the manifest plus a storage
reference instead, never a half-written bundle. The response's `locker_id`/
`digest` land on the `exports` row. No `caver_case`, or Caver not
configured: the export still completes and is downloadable, recorded
LOCALLY ONLY, same "not fatal, just not externally witnessed" shape as an
unconfigured audit anchor (see "The deposit target" above).

### Downloading

`POST /api/v1/exports/{id}/download-link` (admin only) mints a bearer token,
default `SQUAREUP_EXPORT_DOWNLOAD_TTL_HOURS` (24) hours, and returns it
exactly once: only its sha256 is stored
(`squareup.export_downloads.token_hash`, same convention as
`api_keys.key_hash`). `GET /api/v1/exports/download?token=` streams the
zip -- no session or API key required, the token is the whole credential,
same shape as `/api/share/{token}/messages` -- and writes `export.downloaded`.
`SQUAREUP_EXPORT_DOWNLOAD_ONE_TIME=1` makes the first successful download
the last one for that link; unset, a link works repeatedly until it
expires.

### Running it

- **API (admin only):** `POST /api/v1/exports` `{"scope": {...},
  "caver_case"?: "..."}`, `GET /api/v1/exports`, `GET /api/v1/exports/{id}`,
  `POST /api/v1/exports/{id}/download-link`, `GET
  /api/v1/exports/download?token=`.
- **Script:** `node --experimental-strip-types scripts/exports-run.mjs
  [--limit=5]` processes up to `--limit` currently-`queued` exports, oldest
  request first. This is the documented way to run queued exports against
  the **hosted** deployment, operator-run, since Netlify has no built-in
  scheduler (same reasoning as `audit-anchor-run.mjs`/
  `retention-purge.mjs`).
- **Self-host:** the `shippers` sidecar loop (`scripts/self-host-shippers.mjs`)
  runs `exports-run.mjs` every cycle (not gated to one hour, unlike
  retention's nightly purge: an export is something an admin is actively
  waiting on) when `SQUAREUP_EXPORTS_RUN=1` is set. Off by default, same
  on/off convention as `SQUAREUP_RETENTION_PURGE`. See
  `docs/SELF-HOSTING.md` "Exports".
- **Settings UI:** `/settings/exports` (admin only), a request form (scope
  selectors, an optional Caver case) and a list of every export with its
  status, size, sha256, locker id, and a Download button that mints a link
  and redirects straight to it.
