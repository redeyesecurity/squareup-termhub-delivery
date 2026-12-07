-- Idempotency keys.
--
-- Found by the concurrent name test: 24 requests produced 30 agents. Six inserts
-- succeeded and their responses were lost to a reset connection, so the client's
-- retry created a second agent for the same logical request. The allocator was
-- correct, every name distinct; the endpoint simply had no way to know it had
-- already done the work.
--
-- That matters more for a fleet than for a person: agents retry on a network
-- blip as a matter of course, so without this, orphaned identities accumulate
-- quietly and nobody notices until the roster is full of names nothing answers to.

create table if not exists squareup.idempotency_keys (
  key        text primary key,
  actor_id   uuid references squareup.actors(id) on delete cascade,
  endpoint   text not null,
  status     int not null,
  response   jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists idempotency_keys_created_idx on squareup.idempotency_keys (created_at desc);
