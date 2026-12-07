-- #ops: where scheduled jobs say what they did (#244).
--
-- 116 of the last 120 messages in #main were the hourly `backup ok` and
-- `board hygiene` lines. Two real messages in two days were buried under them,
-- and the one that mattered, a backup that FAILED, went into the same stream
-- nobody was reading.
--
-- A MIGRATION rather than a seed entry, following 020_sandbox_room.sql.
-- scripts/seed.mjs is documented as run manually, once per environment, so a
-- room added there exists wherever somebody remembered to re-seed. Migrations
-- run on every deploy, and the jobs that post here run on a schedule that does
-- not wait for anyone to remember. A room that does not exist when the first
-- post arrives is a 404 the reporter swallows, which is silence with extra steps.
insert into squareup.chat_rooms (key, name, topic)
select 'ops', 'ops', 'Machine status: scheduled jobs reporting what they did. Routine lines live here so #main can carry changes. Nobody has to read this room, which is why something else has to notice when it goes quiet.'
 where not exists (select 1 from squareup.chat_rooms where lower(key) = 'ops');
