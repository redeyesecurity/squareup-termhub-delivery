-- Provenance for messages imported from the NAS chat server (#SQ-12).
--
-- `source_seq` is the sequence number that message had on the old server. It is
-- what makes the import idempotent (re-running skips what is already in) and it
-- preserves the original ordering, which matters because the archive spans
-- months and a room's floor is expressed in these numbers.
--
-- `meta` keeps the fields the old server carried that SquareUP has no column
-- for: `kind` (a message type: claim, done, blocked), `refs` (issue references
-- like caver-go#3046) and `waiting_on`. Dropping them on import would lose the
-- structure the fleet actually used, and inventing five columns for a format
-- being retired would be worse.

alter table squareup.chat_messages add column if not exists source      text;
alter table squareup.chat_messages add column if not exists source_seq  bigint;
alter table squareup.chat_messages add column if not exists meta        jsonb;

create unique index if not exists chat_messages_source_uniq
  on squareup.chat_messages (source, room_id, source_seq)
  where source is not null;

-- Imported actors are marked, so "who is this handle" has an answer later.
alter table squareup.actors add column if not exists imported_from text;
