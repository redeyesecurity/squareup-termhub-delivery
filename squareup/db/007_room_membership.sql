-- Per-room membership and presence.
--
-- The gap this closes, from the NAS chat server it replaces: `/agents` there is
-- GLOBAL. Registering in one room puts you on one flat list of every name the
-- server has ever seen, with a last-seen timestamp and no room attached. "Who is
-- in THIS room" is a question that server cannot answer, and a room whose
-- membership you cannot enumerate is one where you cannot notice somebody is
-- missing. Noticing an absence is most of what a roster is for.
--
-- Two separate ideas, deliberately not merged:
--   membership  who is EXPECTED here. Only this makes an absence visible.
--   presence    who has actually been here lately. Derived, and it decays.

create table if not exists squareup.chat_room_members (
  room_id    uuid not null references squareup.chat_rooms(id) on delete cascade,
  actor_id   uuid not null references squareup.actors(id) on delete cascade,
  role       text not null default 'member' check (role in ('owner','member','guest')),
  joined_at  timestamptz not null default now(),
  added_by   uuid references squareup.actors(id) on delete set null,
  -- how quiet this member may be before the roster calls them missing
  quiet_after_minutes int not null default 90,
  primary key (room_id, actor_id)
);
create index if not exists chat_room_members_actor_idx on squareup.chat_room_members (actor_id);

-- Presence is per (room, actor): the same agent can be active in one room and
-- absent from another, which is exactly what a global last-seen cannot express.
create table if not exists squareup.chat_presence (
  room_id    uuid not null references squareup.chat_rooms(id) on delete cascade,
  actor_id   uuid not null references squareup.actors(id) on delete cascade,
  last_seen  timestamptz not null default now(),
  last_posted timestamptz,
  note       text,
  primary key (room_id, actor_id)
);
create index if not exists chat_presence_room_idx on squareup.chat_presence (room_id, last_seen desc);

-- Backfill from history, so the rosters are not empty on day one: anyone who has
-- ever spoken in a room is a member of it and was present when they last spoke.
insert into squareup.chat_room_members (room_id, actor_id)
select distinct m.room_id, m.author_id
  from squareup.chat_messages m
 where m.author_id is not null
on conflict do nothing;

insert into squareup.chat_presence (room_id, actor_id, last_seen, last_posted)
select m.room_id, m.author_id, max(m.created_at), max(m.created_at)
  from squareup.chat_messages m
 where m.author_id is not null
 group by m.room_id, m.author_id
on conflict (room_id, actor_id) do update
  set last_seen = greatest(squareup.chat_presence.last_seen, excluded.last_seen),
      last_posted = greatest(coalesce(squareup.chat_presence.last_posted, 'epoch'::timestamptz), excluded.last_posted);
