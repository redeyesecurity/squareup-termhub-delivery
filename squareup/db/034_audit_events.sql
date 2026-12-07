-- Immutable, hash-chained audit trail (SQ-987 slice 1, redeye_squareup#272).
--
-- THIS IS A THIRD TRAIL, NOT A RENAME OF THE OTHER TWO.
--
--   squareup.app_logs      best-effort operational log, written after the
--                          response, dropped on a frozen instance (db/022).
--   squareup.events        the ticket-level activity feed and Caver tap:
--                          what happened to an ISSUE, keyed on issue_id,
--                          writable and prunable by the app role (db/001).
--   squareup.audit_events  who did what, provably, in order, across the
--                          whole app (reads, writes, joins, keys, logins).
--                          Written by src/lib/audit.ts:recordAudit from the
--                          route layer, so the actor and request id are
--                          real. Chained by sha256(prev_hash + this row), so
--                          a row cannot be edited or removed without
--                          breaking every hash after it, and cannot even be
--                          attempted by the app role: UPDATE, DELETE and
--                          TRUNCATE are both revoked from squareup_app and
--                          refused by a trigger, so a misconfigured grant is
--                          not enough to make a row mutable.
--                          scripts/audit-verify.mjs walks the chain.
--
-- WHY A SEPARATE TABLE AND NOT A COLUMN ON events. events already fans out
-- across issues, projects, chat and actions with no single shape a hash chain
-- can commit to, and it is legitimately writable by the app for ordinary
-- reasons (a migration backfilling a field, a comment edit's trail). An audit
-- row must never be UPDATE-able or DELETE-able by anything; that is a
-- property this table gets by grant and by trigger, not one `events` could
-- adopt without breaking everything that already writes to it.
--
-- WHY `tenant` ALREADY EXISTS, WITH A DEFAULT. There is no tenant column
-- anywhere in this schema yet: SquareUP is single-tenant per deployment today
-- (docs/CAVER-ALIGNMENT.md, SQ-985's premise, confirmed by grep). This table
-- is built ahead of that so SQ-985 does not have to touch the chain's shape,
-- only start passing a real value; every row today carries 'default' and the
-- chain is one sequence, this deployment's.
--
-- THE CHAIN IS PER TENANT, NOT GLOBAL. `seq` restarts at 1 per tenant, and
-- `unique (tenant, seq)` is the ordering guarantee recordAudit's per-tenant
-- advisory lock (src/lib/audit.ts) serializes writers against. A single
-- global sequence would make one busy tenant's write rate the lock
-- contention every other tenant's write waits behind, once there is more
-- than one.

create table if not exists squareup.audit_events (
  id           bigserial primary key,
  tenant       text not null default 'default',
  seq          bigint not null,
  at           timestamptz not null default now(),
  actor_id     uuid references squareup.actors(id) on delete set null,
  actor_handle text,
  actor_kind   text,
  action       text not null,
  object_type  text,
  object_id    text,
  project_key  text,
  room_key     text,
  request_id   text,
  ip           inet,
  detail       jsonb not null default '{}'::jsonb,
  prev_hash    text,
  hash         text not null
);

-- The ordering guarantee the chain depends on, and the index the verify
-- script and recordAudit's "what is the last row" read both ride.
create unique index if not exists audit_events_tenant_seq_key on squareup.audit_events (tenant, seq);
-- Human/operator queries: what happened to this tenant recently, by action,
-- by the thing it happened to.
create index if not exists audit_events_tenant_at_idx on squareup.audit_events (tenant, at desc);
create index if not exists audit_events_action_idx    on squareup.audit_events (action, at desc);
create index if not exists audit_events_object_idx    on squareup.audit_events (object_type, object_id) where object_id is not null;

-- 012's `alter default privileges` grants squareup_app select/insert/update/
-- delete on every new table in this schema at the moment it is created, which
-- already happened above. These three lines are what claw that back down to
-- append-only: without them the trigger below is the ONLY thing stopping a
-- write, and defence in depth means both, not either.
revoke update, delete, truncate on squareup.audit_events from squareup_app;
grant select, insert on squareup.audit_events to squareup_app;
grant usage, select on sequence squareup.audit_events_id_seq to squareup_app;

-- Belt and braces, per the comment above: a grant can be gotten wrong (or
-- reverted by a future migration that forgets this one exists), a session
-- that owns the table is not bound by its own grants, and a trigger is the
-- one thing that stops both. `old.id` is safe to read from a BEFORE DELETE
-- trigger too; there is no `new` in that case.
create or replace function squareup.audit_events_immutable() returns trigger as $$
begin
  raise exception 'squareup.audit_events is append-only: % on row % is not permitted', tg_op, old.id;
end $$ language plpgsql;

drop trigger if exists audit_events_no_update on squareup.audit_events;
create trigger audit_events_no_update before update on squareup.audit_events
  for each row execute function squareup.audit_events_immutable();

drop trigger if exists audit_events_no_delete on squareup.audit_events;
create trigger audit_events_no_delete before delete on squareup.audit_events
  for each row execute function squareup.audit_events_immutable();

comment on table squareup.audit_events is
  'Append-only, hash-chained audit trail (SQ-987 slice 1). One row per '
  'consequential action, written by src/lib/audit.ts:recordAudit from the '
  'route layer. squareup_app has select+insert only; update/delete/truncate '
  'are both revoked and trigger-refused. Verify with scripts/audit-verify.mjs.';

-- ---------------------------------------------------------------------------
-- Chain heads: one row per tenant naming the last audit_events row deposited
-- into Caver's Evidence Locker as an anchor (src/lib/audit-anchor.ts).
--
-- THIS IS NOT THE RUNNING CHAIN HEAD. recordAudit never reads this table; it
-- finds the last (seq, hash) to extend by reading squareup.audit_events
-- itself, under its own per-tenant advisory lock. This table only records
-- anchors, which happen on an hourly cadence (or on demand through
-- POST /api/v1/admin/audit/anchor), not once per write. Conflating the two
-- would mean a slow or failed anchor blocks every ordinary write from being
-- recorded at all, which is exactly the "audit outage takes the product
-- down" failure recordAudit exists to refuse.
-- ---------------------------------------------------------------------------
create table if not exists squareup.audit_chain_heads (
  tenant      text primary key,
  seq         bigint not null,
  hash        text not null,
  anchored_at timestamptz not null default now(),
  locker_id   text,
  digest      text
);

-- Same belt-and-braces reasoning as above, narrowed to what this table
-- actually needs: the anchor route UPSERTs one row per tenant, so UPDATE is
-- the normal path here (unlike audit_events) and stays granted by 012's
-- default privileges; only DELETE and TRUNCATE are clawed back, since an
-- anchor record disappearing is the one thing that should never happen
-- silently.
revoke delete, truncate on squareup.audit_chain_heads from squareup_app;

comment on table squareup.audit_chain_heads is
  'One row per tenant: the last audit_events (seq, hash) anchored into '
  'Caver''s Evidence Locker, and the locker id/digest of that deposit. '
  'Written by POST /api/v1/admin/audit/anchor (src/lib/audit-anchor.ts). '
  'Not a cache of the live chain head: recordAudit never reads this table.';
