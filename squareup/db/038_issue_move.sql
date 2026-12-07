-- 038: moving an issue between projects keeps a permanent alias for its old
-- key (#285, SQ-885, SQ-1298).
--
-- Matt asked for this twice: BIDS-22 -> REDEYE (SQ-885, 2026-09-03) and
-- BIDS-48 -> CAVER (SQ-1298, 2026-09-20). Both times the workaround was
-- close-and-recreate, which loses the key, the comments' authorship, the
-- event history and the claim. `POST /issues/{key}/move`
-- (src/lib/issue-move.ts) keeps the same issue id and re-keys it from the
-- target project's next_number; this table is what makes the OLD key keep
-- answering afterward, since chat, PR bodies and autolinks already reference
-- it and a 404 the day it moves is worse than the workaround it replaces.
--
-- `old_key` is the primary key, not a surrogate id: a key names at most one
-- issue ever, moved or not (the unique index on `issues (upper(key))` already
-- guarantees that going forward, and `issue-move.ts` never re-keys an issue
-- into a key an alias already claims), so the natural key IS the identity and
-- a lookup is `where old_key = upper($1)`, no join needed to answer "is this
-- an alias". Always stored uppercase (issue keys are always uppercase: the
-- project key is upper()'d at creation, 001_init.sql), so every reader
-- compares with upper() defensively but the stored value never needs it.
--
-- `on delete cascade` on issue_id: the issue disappearing takes its aliases
-- with it, the same as every other row that hangs off an issue (comments,
-- events, links, 001_init.sql).
--
-- `moved_by` is `on delete set null`, not a bare reference like
-- `audit_events.actor_id` (037_audit_actor_no_fk.sql): this table is NOT
-- append-only evidence (the audit row `issue-move.ts` writes is the evidence;
-- this is a live routing table), so recording who moved it is best-effort and
-- an actor delete later must not break the redirect.
create table if not exists squareup.issue_key_aliases (
  old_key  text primary key,
  issue_id uuid not null references squareup.issues(id) on delete cascade,
  moved_at timestamptz not null default now(),
  moved_by uuid references squareup.actors(id) on delete set null
);
create index if not exists issue_key_aliases_issue_idx on squareup.issue_key_aliases (issue_id);

comment on table squareup.issue_key_aliases is
  'Old keys that now redirect to a moved issue (#285, SQ-885, SQ-1298). '
  'old_key is always stored uppercase. Populated by src/lib/issue-move.ts '
  'inside the same transaction that re-keys the issue, carrying forward any '
  'older aliases that already pointed at it, so a twice-moved issue answers '
  'to every key it has ever held.';
