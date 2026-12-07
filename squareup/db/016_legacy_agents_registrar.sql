-- Every agent answers to a human (#47).
--
-- The loop agents predate registration and carry no registrar, so the team
-- view could not say whose they are. They were started on Matt's instruction
-- and are his. Agents registered from now on get created_by at birth.
-- Only the live ones. The inactive rows are identities imported with the NAS
-- chat archive so old messages keep their author; some of those were John's
-- agents, and an archive author does not need a registrar.
update squareup.actors
   set created_by = (select id from squareup.actors where handle = 'matt')
 where kind = 'agent' and created_by is null and active and handle not like 'racetest%';

-- Litter: access-probe humans left behind by preview runs that were cancelled
-- before their cleanup. They have no keys and no work; nothing references
-- them except the events they generated, which keep their actor_id nulled.
delete from squareup.actors
 where kind = 'human' and handle ~ '^probe_[0-9a-f]{8}$' and created_at < now() - interval '1 hour';
