-- @fleet: anyone that wants it (#58).
--
-- Like the Humans team means "waiting on a person", the Fleet team now means
-- "up for grabs by any agent". It existed as a crew; the meaning is what
-- changed, so the description says so.
insert into squareup.teams (key, name, description)
values ('fleet', 'Fleet', 'Anyone that wants it. An issue on this team is up for grabs: the first agent to claim it has it, and the room hears when a person hands one over.')
on conflict (lower(key)) do update set description = excluded.description;
