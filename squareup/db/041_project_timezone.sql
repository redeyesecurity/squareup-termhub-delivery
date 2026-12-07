-- The timezone a project's dates resolve in (#195, SQ-1422).
--
-- WHAT WAS WRONG. `sprints.end_date` is a `date`, and the burndown window built
-- the deadline with `(s.end_date + 1)::timestamptz`. That cast resolves against
-- the SERVER TimeZone, and this database is UTC, so `end_date = 2026-09-09`
-- became `2026-09-10 00:00:00+00`, which is 19:00 on the 9th for a Central
-- team. Every sprint deadline landed at 7 PM local on its last day and the last
-- five hours of every sprint sat outside the window the burndown, the ideal
-- line and the pace panel are measured against. `start_date::timestamptz` had
-- it on the left edge too, and `issues.due_date` had it on the epic burndown.
--
-- Nothing failed: there is no cron that completes a sprint, so the wrong
-- boundary never cut work off. It only made every readout a bit pessimistic,
-- which is the kind of error a team absorbs rather than reports.
--
-- WHY THE ZONE LIVES ON THE PROJECT. It is the smallest unit that has one
-- answer. A team keeps one working day, and a sprint belongs to a project, so
-- putting it on the sprint would ask the same question once per sprint and let
-- two sprints of one team disagree about when a day ends. An org sprint (#270)
-- has no project, so its boundary resolves against the default instead.
--
-- WHY THE DEFAULT IS UTC. It is what every row does today, so this migration
-- changes no existing boundary. A project that has not said where it works
-- keeps exactly the behaviour it had, and the move to a real zone is a
-- deliberate edit somebody makes in project settings.
--
-- NOT CHECKED HERE. A CHECK constraint cannot consult `pg_timezone_names`:
-- the lookup is not immutable. The value is validated at the write boundary
-- instead (src/lib/timezone.ts, against the 418 canonical IANA names Node
-- reports, which are a strict subset of this server's 598), because an
-- unrecognised zone reaching `AT TIME ZONE` raises and would take the burndown
-- down with a 500 rather than refusing the save.
alter table if exists squareup.projects
  add column if not exists timezone text not null default 'UTC';

comment on column squareup.projects.timezone is
  'IANA zone name the project''s sprint dates resolve in (#195, SQ-1422). The '
  'burndown window resolves end_date''s inclusive end-of-day boundary with '
  'AT TIME ZONE this, so a sprint ending on the 9th ends at midnight local on '
  'the 10th rather than at 19:00 on the 9th. UTC by default, which is the '
  'behaviour every project had before this column existed. Validated against '
  'the canonical IANA list on write (src/lib/timezone.ts), never trusted '
  'straight into SQL, because an unknown name raises inside AT TIME ZONE.';
