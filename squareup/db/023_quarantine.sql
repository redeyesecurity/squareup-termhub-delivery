-- Quarantine: read everything, write only into #quarantine (SQ-349).
--
-- What a detector needs when an agent misbehaves (SQ-350) is a way to stop it
-- WRITING without stopping it reading or hiding what it did. Deactivating the
-- account ends the session and the audit trail with it; revoking the key does
-- the same and leaves the agent looping on 401 with nothing to say. Quarantine
-- keeps the actor logged in, keeps every read it had, and narrows every write
-- to one room, so a quarantined agent can still be asked what happened and can
-- still answer.
--
-- WHY THIS IS NOT A THIRD VALUE IN `access`. `access` is REACH: what an actor
-- can SEE. db/010 split that from role after conflating the two once already,
-- and quarantine is a statement about what an actor may DO. Folding it into the
-- reach column would mean quarantining a `scoped` outsider WIDENED it to
-- read-all, silently, and that lifting the quarantine had nothing to restore
-- the old reach from. So it is its own column, orthogonal, and an actor keeps
-- exactly the reach it had while quarantined.
alter table squareup.actors
  add column if not exists quarantined_at timestamptz,
  add column if not exists quarantined_by uuid references squareup.actors(id) on delete set null,
  add column if not exists quarantine_reason text;

create index if not exists actors_quarantined_idx on squareup.actors (quarantined_at)
  where quarantined_at is not null;

-- The one room a quarantined actor may write to. Seeded like #sandbox, because
-- a quarantine that points at a room nobody created is a refusal with nowhere
-- to go: the actor is told where it may write and finds a 404 there.
insert into squareup.chat_rooms (key, name, topic)
select 'quarantine', 'quarantine',
       'Quarantined actors post here. Reads are unchanged; this is the only room a quarantined actor may write to.'
 where not exists (select 1 from squareup.chat_rooms where lower(key) = 'quarantine');
