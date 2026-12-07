-- Retention policies and legal hold (SQ-987 slice 2, redeye_squareup#274).
--
-- Two tables and one narrow, session-gated addition to slice 1's
-- immutability trigger.
--
-- retention_policies: per tenant, optionally scoped down to one room or
-- project, how long a kind of row lives. `days is null` means keep forever,
-- and so does having NO row here at all for a given tenant/scope/kind:
-- retention is opt-in, never a silent default that starts deleting data
-- nobody configured. `scope_type = 'tenant'` policies carry `scope_key =
-- null`; 'room'/'project' policies carry the room's or project's key. Most
-- specific wins: room or project beats tenant for the same kind
-- (src/lib/retention-plan.ts `resolvePolicy`).
--
-- legal_holds: an unreleased hold on a room, project, issue or actor blocks
-- every purge kind for everything under that scope, regardless of any
-- policy's days. `released_at is null` is "currently held"; a hold row is
-- NEVER deleted, only released (`released_by`/`released_at` set), so the
-- hold's own history stays part of the record (src/lib/retention.ts
-- `placeHold`/`releaseHold`).
--
-- ---------------------------------------------------------------------------
-- WHY audit_events_immutable() GAINS ONE NARROW CARVE-OUT HERE, NOT A REWRITE.
--
-- db/034 made squareup.audit_events unconditionally append-only: no UPDATE,
-- no DELETE, by grant AND by trigger, full stop. Slice 2 needs a purge that
-- CAN remove audit rows, but ONLY the OLD prefix that sits AT OR BEFORE an
-- anchored chain head, never anything after the newest anchor (src/lib/
-- retention-plan.ts has the full reasoning: the chain must stay verifiable
-- FORWARD from a retained anchor, so the unanchored tail is exactly what
-- must never gain a gap). That is a real exception to slice 1's rule, not a
-- bypass of it: UPDATE stays blocked unconditionally, forever, for every
-- caller, with no carve-out of any kind, because there is no retention
-- reason to ever rewrite a row in place. Only DELETE gets a gate, and only
-- when `squareup.allow_audit_purge` is `SET LOCAL`'d to 'on' for the
-- duration of one transaction (src/lib/retention.ts `purgeAuditRows`), so
-- the app role can never delete an audit row by accident, by a bug in an
-- unrelated query, or from a session that never called into the purge path.
-- The GUC is read with `current_setting(..., true)` (missing_ok), so a
-- session that never sets it reads as unset rather than erroring.
-- ---------------------------------------------------------------------------

create table if not exists squareup.retention_policies (
  id         uuid primary key default gen_random_uuid(),
  tenant     text not null default 'default',
  scope_type text not null check (scope_type in ('tenant','room','project')),
  scope_key  text,
  kind       text not null check (kind in ('messages','comments','attachments','audit')),
  days       int check (days is null or days > 0),
  updated_by uuid references squareup.actors(id) on delete set null,
  updated_at timestamptz not null default now(),
  check ((scope_type = 'tenant') = (scope_key is null))
);
-- coalesce(scope_key, '') because Postgres treats NULL as distinct in a
-- unique index: without it, nothing would stop two 'tenant' rows (both
-- scope_key null) for the same tenant+kind.
create unique index if not exists retention_policies_scope_key
  on squareup.retention_policies (tenant, scope_type, coalesce(scope_key, ''), kind);
create index if not exists retention_policies_tenant_idx on squareup.retention_policies (tenant);
create index if not exists retention_policies_scope_idx on squareup.retention_policies (scope_type, scope_key);

-- squareup.audit_chain_heads is db/034's (already merged, slice 1); this is
-- the one additive column slice 2 needs on it. Retention's purge decides
-- whether an anchor is old enough to authorize deleting the audit prefix up
-- to and including it (src/lib/retention-plan.ts), and it needs the
-- ANCHORED ROW's own `at`, not `anchored_at` (when the anchor action ran,
-- a different and looser timestamp). Storing it here, at anchor time, means
-- that check never has to join back to squareup.audit_events for a row a
-- prior purge may have already removed: audit_chain_heads is self-
-- sufficient as the verification base once its own row is gone
-- (scripts/audit-verify.mjs bridges from it the same way). Nullable: a head
-- anchored before this column existed reads as "age unknown", which
-- src/lib/retention-plan.ts treats as "not old enough", the conservative
-- direction to be wrong in, until the next anchor pass fills it in.
alter table squareup.audit_chain_heads add column if not exists at timestamptz;
comment on column squareup.audit_chain_heads.at is
  'The anchored audit_events row''s own `at` (not anchored_at, when the anchor ran). '
  'Set by src/lib/audit-anchor.ts anchorTenant. Null means unknown/not yet backfilled, '
  'which src/lib/retention-plan.ts treats as "this anchor is not old enough to purge to".';

create table if not exists squareup.legal_holds (
  id          uuid primary key default gen_random_uuid(),
  tenant      text not null default 'default',
  scope_type  text not null check (scope_type in ('room','project','issue','actor')),
  scope_key   text not null,
  reason      text not null,
  placed_by   uuid references squareup.actors(id) on delete set null,
  placed_at   timestamptz not null default now(),
  released_by uuid references squareup.actors(id) on delete set null,
  released_at timestamptz
);
create index if not exists legal_holds_scope_idx on squareup.legal_holds (tenant, scope_type, scope_key);
-- The hot path a purge actually reads: only unreleased holds ever block
-- anything, and this is the index that lookup rides.
create index if not exists legal_holds_active_idx
  on squareup.legal_holds (tenant, scope_type, scope_key) where released_at is null;

comment on table squareup.retention_policies is
  'Per-tenant retention, optionally scoped to a room or project (SQ-987 slice 2). '
  'days is null, or no row at all, means keep forever; most specific scope wins '
  '(src/lib/retention-plan.ts resolvePolicy).';
comment on table squareup.legal_holds is
  'Legal holds on a room/project/issue/actor that block purge regardless of policy '
  '(SQ-987 slice 2). Never deleted, only released (released_by/released_at).';

create or replace function squareup.audit_events_immutable() returns trigger as $$
begin
  if tg_op = 'DELETE' and coalesce(current_setting('squareup.allow_audit_purge', true), '') = 'on' then
    return old;
  end if;
  raise exception 'squareup.audit_events is append-only: % on row % is not permitted', tg_op, old.id;
end $$ language plpgsql;

comment on function squareup.audit_events_immutable() is
  'UPDATE is refused unconditionally, always, for every caller. DELETE is refused '
  'unless squareup.allow_audit_purge is SET LOCAL to on for the duration of the '
  'deleting transaction (src/lib/retention.ts purgeAuditRows, SQ-987 slice 2, '
  'redeye_squareup#274): the retention purge''s own path, never a blanket grant.';
