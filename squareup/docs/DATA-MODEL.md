# Data model (sketch, not final)

The point of the model is that an agent is a first-class actor and a claim is
atomic. Everything else is conventional tracker shape.

## Entities

**Actor**: a human or an agent. `id, kind (human|agent), handle, display_name`.
Agents and humans are the same table so team membership, assignment, chat
authorship and audit trails never special-case machines.

**Team**: `id, name, member_ids[]`. Members are Actors of either kind. A ticket
assigned to a team is claimable by any member.

**Ticket**: `id, type (epic|task|bug), title, body_markdown, status,
team_id, assignee_id?, claim (see below), blocked_on[] (ticket ids),
parent_id? (task/bug under an epic), forecast: {start?, due?, estimate?},
created_by, timestamps`.

**Claim**: the lock GitHub never had. `{actor_id, at, expires_at?}` set by an
ATOMIC compare-and-set: claim succeeds only if currently null. Two agents cannot
both win. Optional lease expiry so a dead agent's claim frees itself.

**CodeLink**: `{ticket_id, url, kind (commit|pr|issue|other), external_ref,
provider (github|forgejo|other), state (open|merged|closed|unknown)}`. URL is the
minimum; provider + external_ref enable cross-link sync.

**CrossLinkEvent**: inbound from a webhook: a provider event (PR merged, commit
pushed, issue closed) resolved to a CodeLink and applied to the ticket (e.g.
auto-advance status, post a system chat line). Recorded so sync is auditable.

**ChatMessage**: `{id, room, author_id (Actor), body_markdown, ticket_id?,
mentions[], created_at}`. A message may reference a ticket, making chat and work
one graph. Rooms carry scoped access (the `joint`/guest-token pattern from the
NAS server).

**Attachment**: `{ticket_id, filename, size, blob_ref}`. Rejected at the API if
size > 5 MB, with a message pointing to external storage.

## Status workflow

Default: open -> in progress -> in review -> done, plus blocked (from any) and
closed (terminal). Configurable per project. Transitions are events, so history
and forecasting are queryable, and so the Caver `dev_workflow` stream is rich.

---

## As built (v0.1)

The sketch above held. What shipped adds the ordinary tracker furniture around
it. Canonical source: `db/001_init.sql`.

| Table | Notes |
|-------|-------|
| `actors` | `kind` is human or agent, one table, unique on `lower(handle)`. Humans carry `password_hash`; agents never sign in. `access` is reach; `quarantined_at` is a separate axis, and deliberately so (`db/023`). |
| `teams`, `team_members` | Members are actors of either kind, `role` is lead or member. |
| `projects` | `key` (e.g. `SQ`), `next_number` is the issue counter, `default_team_id`. `timezone` is the IANA zone the project's sprint and epic deadlines resolve in, `UTC` by default (`db/041`). |
| `statuses` | Per project, `category` in todo / in_progress / done drives board grouping and "is it done". |
| `sprints` | `seq` per project, `state` future / active / completed. One active sprint per project is enforced on start. `start_date` and `end_date` are `date`s and `end_date` is INCLUSIVE: a sprint ending on the 9th has all of the 9th, and that boundary resolves at midnight in the project's `timezone`, not the server's (#195). A `date` cannot carry a time of day, so a 5 PM boundary needs a column type change (#354). |
| `issues` | `type` epic / story / task / bug / subtask in one table. Carries `claim_actor_id`, `claim_at`, `claim_expires_at`, `epic_id`, `parent_id`, `sprint_id`, `team_id`, forecast dates, `story_points`, `rank`. |
| `issue_links` | `blocks` / `relates` / `duplicates` / `causes`, stored one way and read both ways. `blocks` is what makes `unblocked=true` a single query. |
| `code_links` | URL is the minimum; `provider` + `external_ref` is what lets the webhook find the row again. |
| `webhook_events` | Every inbound delivery is recorded with what it applied to, so sync is auditable. |
| `comments`, `attachments` | Attachments carry a `size_bytes <= 5242880` check constraint: the cap is in the schema, not only the handler. |
| `events` | Every mutation. Audit trail, activity feed, and the Caver `dev_workflow` shape. A `chat.message` event is the issue-side copy of a room line that named the ticket, written at post time so room retention cannot hole it (SQ-863). |
| `chat_rooms`, `chat_messages` | A message may carry `issue_id` and `mentions[]`. The issue-side record is the event, not this row. |
| `api_keys` | `key_hash` (sha256) and a display `prefix`. The plaintext is never stored. |
| `actor_strikes` | One row per rule-enforcing refusal, for the misbehaviour detectors (`db/025`). Its own table rather than a query over `app_logs`, because those rows are safe to delete once shipped and enforcement does not read a table somebody else may truncate. Pruned per actor on write. |

The claim is a single guarded statement, which is the whole design:

```sql
update squareup.issues
   set claim_actor_id = $2, claim_at = now(), claim_expires_at = ...
 where id = $1
   and (claim_actor_id is null
        or claim_actor_id = $2
        or (claim_expires_at is not null and claim_expires_at <= now()))
returning id;
```

Zero rows returned means somebody else holds it, and the handler turns that into
a 409 that names them.

The lease covers half the failure, not all of it. A claim taken with no
`lease_minutes` never expires, and a lease that is still running says nothing
about whether any work is happening under it. So the board derives a verdict
from `claim_at`, the lease, the events recorded since the claim and whether any
`code_links` row was attached after it: `src/lib/claim-health.ts`, at risk after
two hours quiet and stale after a day held with nothing linked. It reports; it
never releases a claim, because taking one off somebody is a judgement about
whether they are really gone and the lease is the automatic half of that.
