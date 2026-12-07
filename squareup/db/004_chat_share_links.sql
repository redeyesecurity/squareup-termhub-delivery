-- Public, read-only links to a single chat room.
--
-- The token IS the credential, so the link is a capability: anyone holding it
-- reads that room and nothing else. Two properties borrowed from the NAS chat
-- server's guest tokens, because they are what make a shared link safe to send:
--
--   min_seq  a floor, not a default. It is the newest message id at the moment
--            the link was minted, so a link shared today cannot read yesterday.
--   room_id  enforced on every read. A share link never widens to another room.
--
-- The token is stored in the clear on purpose: the whole point is that Matt can
-- come back and copy the link again. Revoking is one row update and is instant.

create table if not exists squareup.chat_share_links (
  id             uuid primary key default gen_random_uuid(),
  room_id        uuid not null references squareup.chat_rooms(id) on delete cascade,
  token          text not null unique,
  label          text,
  min_seq        bigint not null default 0,
  created_by     uuid references squareup.actors(id) on delete set null,
  created_at     timestamptz not null default now(),
  expires_at     timestamptz,
  revoked_at     timestamptz,
  last_viewed_at timestamptz,
  view_count     bigint not null default 0
);
create index if not exists chat_share_links_room_idx on squareup.chat_share_links (room_id, created_at desc);
