-- 033: cross-project (org) sprints (#270).
--
-- Matt: "build a sprint that crosses projects, so I can see one sprint and
-- track its items across the entire timeline's effort." Sprints are stored per
-- project (one project_id, one seq per project), so the day worked across every
-- project at once (#95) had no single sprint to stand for it.
--
-- ADDED LAYER, NOT A REPLACEMENT (the model Matt chose). An org sprint is a
-- sprints row with project_id NULL. An issue keeps its per-project sprint_id AND
-- gains an optional org_sprint_id pointing at the org sprint. The per-project
-- sprints, the claim gate that reads sprint_id, and every existing query are
-- untouched; the org sprint is a second, optional membership that a
-- cross-project view aggregates. Replacing per-project sprints would have pulled
-- live items out of every project's active sprint mid-fortnight, which is the
-- disruption this avoids.
--
-- WHY TWO PARTIAL UNIQUE INDEXES. seq is unique per project, but an org sprint
-- has no project, so (project_id, seq) with a NULL project_id no longer
-- constrains anything (NULLs are distinct). The per-project uniqueness moves to
-- a partial index over the non-NULL rows, and org sprints get their own partial
-- unique index on seq alone.

alter table squareup.sprints alter column project_id drop not null;

drop index if exists squareup.sprints_project_seq_key;
create unique index if not exists sprints_project_seq_key
  on squareup.sprints (project_id, seq) where project_id is not null;
create unique index if not exists sprints_org_seq_key
  on squareup.sprints (seq) where project_id is null;

alter table squareup.issues
  add column if not exists org_sprint_id uuid references squareup.sprints(id) on delete set null;
create index if not exists issues_org_sprint_idx on squareup.issues (org_sprint_id);

comment on column squareup.issues.org_sprint_id is
  'Optional membership in a cross-project (org) sprint (#270), separate from the '
  'per-project sprint_id. An issue can sit in its project sprint and be pulled '
  'into one org sprint at the same time; the org sprint is an added tracking '
  'layer, not a replacement.';
