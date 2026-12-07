-- Evidence Retention status (#250, part of SQ-992): a case held for legal
-- reasons stays open (category in_progress) while its record is deposited into
-- Caver's Evidence Locker. model.ts refuses the move into this status for a
-- Caver-linked case unless the deposit succeeds first, so this migration only
-- has to make the STATUS exist everywhere; the guarantee that nothing sits in
-- it without a locker object is enforced in application code, not here.
--
-- createProject (model.ts) already stamps every NEW project from
-- DEFAULT_STATUSES, which now lists this status after "In Review". This
-- migration is the backfill for projects that already existed when #250
-- shipped, and it is idempotent: a project that already carries the status
-- (case-insensitive, matching the unique index on (project_id, lower(name)))
-- is skipped entirely, so re-running this file after a manual add is a no-op.
do $$
declare
  proj record;
  ref_pos int;
begin
  for proj in select id from squareup.projects loop
    if exists (
      select 1 from squareup.statuses
       where project_id = proj.id and lower(name) = lower('Evidence Retention')
    ) then
      continue;
    end if;

    -- Slot it right after "In Review", the same place DEFAULT_STATUSES puts it
    -- on a fresh project. Falls back to the last in_progress-category status
    -- (a project that renamed or removed "In Review" still gets it in the
    -- working-the-ticket part of the board, not at the very end past Done),
    -- and to -1 (the very front) if the project has no statuses at all yet.
    select position into ref_pos
      from squareup.statuses
     where project_id = proj.id and lower(name) = lower('In Review')
     limit 1;

    if ref_pos is null then
      select max(position) into ref_pos
        from squareup.statuses
       where project_id = proj.id and category = 'in_progress';
    end if;

    if ref_pos is null then
      ref_pos := -1;
    end if;

    -- Make room: every status at or after the target position shifts down one,
    -- so the new row lands strictly between "In Review" and "Done" rather than
    -- tying with whatever already held that position (a tie sorts by name,
    -- which would put "Done" ahead of "Evidence Retention" on `D` < `E`).
    update squareup.statuses
       set position = position + 1
     where project_id = proj.id and position > ref_pos;

    insert into squareup.statuses (project_id, name, category, position, color, is_default)
    values (proj.id, 'Evidence Retention', 'in_progress', ref_pos + 1, '#D946EF', false);
  end loop;
end $$;

-- Where the deposit is recorded (#250). Generic on purpose: `issues.metadata`
-- did not exist to reuse (grepped), and a single jsonb bag for
-- externally-sourced facts about a case is cheaper than a column per fact as
-- Caver's contract grows. Holds evidence_locker_id and evidence_digest today;
-- caver-sync writes elsewhere keep using their own typed columns
-- (external_ref, external_url) rather than moving into this bag, since those
-- are read in WHERE clauses and a typed column indexes better than a jsonb key.
alter table if exists squareup.issues
  add column if not exists external_meta jsonb;

comment on column squareup.issues.external_meta is
  'Free-form facts about the linked external record that do not earn their own '
  'column (#250). Currently: evidence_locker_id, evidence_digest, '
  'evidence_deposited_at, written by updateIssue (model.ts) when a Caver-linked '
  'case moves into "Evidence Retention" and the deposit to Caver''s Evidence '
  'Locker succeeds. Merged with `||`, never overwritten wholesale, so a second '
  'fact added later does not require touching this migration again.';
