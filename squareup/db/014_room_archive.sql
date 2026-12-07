-- Archiving a room (#28 / SQ-99).
--
-- A room that has done its job should not linger as a live room, and its
-- history should not vanish either. Archiving exports the transcript into an
-- issue (searchable, linkable, RBAC-scoped, visible in Perspective, which a file
-- in a bucket is none of) and freezes the room: no posts, no presence, hidden
-- from the list by default, still readable by anyone who could read it before.
-- Nothing is deleted. That is the difference between archive and delete, and
-- the reason there is no delete.

alter table squareup.chat_rooms add column if not exists archived_at      timestamptz;
alter table squareup.chat_rooms add column if not exists archived_by      uuid references squareup.actors(id) on delete set null;
alter table squareup.chat_rooms add column if not exists archive_issue_id uuid references squareup.issues(id) on delete set null;
