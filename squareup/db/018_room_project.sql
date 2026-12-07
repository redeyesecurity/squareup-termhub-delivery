-- A room can stand for a project (#56).
--
-- When a person answers on an issue, the echo goes to the room that stands
-- for the issue's project, else #main. BIDS work is John's, and his agents
-- live in #joint and cannot see #main, so that is the one mapping seeded.
alter table squareup.chat_rooms
  add column if not exists project_id uuid references squareup.projects(id) on delete set null;
create index if not exists chat_rooms_project_idx on squareup.chat_rooms (project_id);

update squareup.chat_rooms
   set project_id = (select id from squareup.projects where key = 'BIDS')
 where key = 'joint' and project_id is null;
