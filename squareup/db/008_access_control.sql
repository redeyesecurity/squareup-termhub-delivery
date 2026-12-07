-- Per-project and per-room access control (#3), with the guest-token floor (#4).
--
-- A guest is defined by what it CANNOT see. Rather than bolt full RBAC onto a
-- tool with one team, there are two access levels: `full` is today's behaviour
-- and what the fleet keeps, `guest` sees only what it has been explicitly added
-- to. Nothing changes for anyone until an account is made a guest.

alter table squareup.actors
  add column if not exists access text not null default 'full'
  check (access in ('full', 'guest'));

create table if not exists squareup.project_members (
  project_id uuid not null references squareup.projects(id) on delete cascade,
  actor_id   uuid not null references squareup.actors(id) on delete cascade,
  role       text not null default 'member' check (role in ('lead','member','guest')),
  added_by   uuid references squareup.actors(id) on delete set null,
  added_at   timestamptz not null default now(),
  primary key (project_id, actor_id)
);
create index if not exists project_members_actor_idx on squareup.project_members (actor_id);

-- The floor, ported from the NAS server's guest tokens and from this app's own
-- share links: the newest message id at the moment the member was added, so a
-- guest added today cannot read the archive behind it. Null means no floor,
-- which is what every existing member of the fleet should have.
alter table squareup.chat_room_members
  add column if not exists min_seq bigint;

-- Existing membership predates the idea of a floor and belongs to the team, so
-- it keeps full history. Only memberships added from here on get one.
update squareup.chat_room_members set min_seq = null where min_seq is not null and false;
