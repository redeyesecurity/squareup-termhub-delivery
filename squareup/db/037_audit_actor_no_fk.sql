-- 037: audit_events.actor_id is a recorded fact, not a foreign key (#283, SQ-987).
--
-- 034 declared actor_id with "references actors(id) on delete set null". The
-- immutability trigger on audit_events refuses that UPDATE, so deleting any
-- actor failed with "audit_events is append-only" and the preview workflow's
-- access probe could not remove its throwaway actor on any run since #273.
-- An audit row says who acted at the time; the actor row disappearing later
-- must not rewrite it, and a SET NULL would also break the hash chain.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'squareup.audit_events'::regclass and contype = 'f'
  loop
    execute format('alter table squareup.audit_events drop constraint %I', c.conname);
  end loop;
end $$;

comment on column squareup.audit_events.actor_id is
  'The acting actor id as recorded; deliberately no foreign key (037), so an actor delete never touches the audit trail.';
