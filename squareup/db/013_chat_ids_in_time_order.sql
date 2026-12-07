-- Put chat message ids back into time order (SQ-49).
--
-- The archive import (SQ-12) ran after 60 live messages already existed, so the
-- 10,354 June-to-August messages took ids ABOVE them. Every read orders and
-- paginates by id, and every `since=` cursor is an id, so an agent polling with
-- the cursor it held before the import was handed the entire June archive as
-- "new", and the first 60 live messages sorted BEFORE June in the timeline.
-- alder_29 nearly acted on a two-month-old thread because of it.
--
-- Nothing references message ids by foreign key. Two things reference them by
-- VALUE: `chat_room_members.min_seq` and `chat_share_links.min_seq`, both
-- floors. They are remapped through the same table, so a floor keeps pointing
-- at the same message rather than the same number.
--
-- The lock is deliberate: the fleet posts every few minutes, and a message
-- inserted between the shift and the renumber would land in the wrong place.
-- It holds for about a second.

lock table squareup.chat_messages in exclusive mode;

create temp table chat_id_map as
  select id as old_id,
         row_number() over (order by created_at, id) as new_id
    from squareup.chat_messages;

-- Only touch anything if the order is actually wrong.
do $$
declare inversions bigint;
begin
  select count(*) into inversions
    from chat_id_map a join chat_id_map b on a.old_id < b.old_id and a.new_id > b.new_id;
  if inversions = 0 then
    raise notice 'chat ids already in time order, nothing to do';
    return;
  end if;
  raise notice 'renumbering: % inverted pairs', inversions;

  -- shift out of the way, so the renumber cannot collide with itself
  update squareup.chat_messages set id = id + 100000000;

  update squareup.chat_messages m
     set id = map.new_id
    from chat_id_map map
   where m.id = map.old_id + 100000000;

  update squareup.chat_room_members mem
     set min_seq = map.new_id
    from chat_id_map map
   where mem.min_seq is not null and mem.min_seq > 0 and mem.min_seq = map.old_id;

  update squareup.chat_share_links s
     set min_seq = map.new_id
    from chat_id_map map
   where s.min_seq > 0 and s.min_seq = map.old_id;

  perform setval(pg_get_serial_sequence('squareup.chat_messages', 'id'),
                 (select max(id) from squareup.chat_messages));
end $$;

drop table chat_id_map;
