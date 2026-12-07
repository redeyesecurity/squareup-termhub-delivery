-- Per-project roles (#8), replacing the binary guest flag from #3.
--
-- Two things the previous cut conflated:
--   reach  what an actor can SEE (full fleet vs scoped to grants)
--   role   what it can DO where it has been granted
--
-- Keeping them separate is what lets a fleet member hold `viewer` on a project
-- (can read it, must not rewrite it) and a scoped outsider hold `owner` on one
-- (runs that project, sees nothing else). "Guest" could express neither, and
-- carried the wrong meaning besides: somebody running a project with you is not
-- a guest of it.

-- Reach. Same two states, honestly named.
alter table squareup.actors drop constraint if exists actors_access_check;
update squareup.actors set access = 'scoped' where access = 'guest';
alter table squareup.actors
  add constraint actors_access_check check (access in ('full', 'scoped'));

-- Roles, ordered. The names are GitHub's on purpose: it is the model people
-- already have in their heads, so nobody has to learn ours.
do $$ begin
  create type squareup.project_role as enum ('viewer', 'contributor', 'maintainer', 'owner');
exception when duplicate_object then null;
end $$;

alter table squareup.project_members
  add column if not exists project_role squareup.project_role not null default 'contributor';

-- Carry the old decorative column across, then stop using it.
update squareup.project_members
   set project_role = case role when 'lead' then 'owner'::squareup.project_role
                                when 'guest' then 'viewer'::squareup.project_role
                                else 'contributor'::squareup.project_role end
 where project_role = 'contributor';

-- A grant on one epic: that epic and everything under it, without the project.
-- For "help me with this body of work" rather than "here are the keys".
create table if not exists squareup.issue_grants (
  issue_id     uuid not null references squareup.issues(id) on delete cascade,
  actor_id     uuid not null references squareup.actors(id) on delete cascade,
  project_role squareup.project_role not null default 'contributor',
  granted_by   uuid references squareup.actors(id) on delete set null,
  granted_at   timestamptz not null default now(),
  primary key (issue_id, actor_id)
);
create index if not exists issue_grants_actor_idx on squareup.issue_grants (actor_id);
