-- The thin human layer on the Perspective view.
--
-- Almost everything a shift handoff needs is already derivable: issue state
-- answers "where does it stand" and the events table answers "what moved".
-- What is NOT in the data is context that never belonged to a ticket, e.g.
-- "customer demo Thursday, leave .30 alone". That is what this table is for,
-- and the deliberately small shape is what keeps it from turning into a chat.

create table if not exists squareup.handoff_notes (
  id         bigserial primary key,
  body       text not null check (char_length(body) between 1 and 280),
  author_id  uuid references squareup.actors(id) on delete set null,
  project_id uuid references squareup.projects(id) on delete cascade,
  pinned     boolean not null default false,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists handoff_notes_recent_idx on squareup.handoff_notes (created_at desc);
