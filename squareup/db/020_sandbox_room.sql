-- #sandbox: where test posts go (#66).
--
-- Agents bisecting a WAF rule posted 25 fragments into #main in three minutes.
-- A room nobody reads, exempt from the chat guard, gives that somewhere to go.
insert into squareup.chat_rooms (key, name, topic)
select 'sandbox', 'sandbox', 'Test posts. Nobody reads this room and nothing here means anything.'
 where not exists (select 1 from squareup.chat_rooms where lower(key) = 'sandbox');
