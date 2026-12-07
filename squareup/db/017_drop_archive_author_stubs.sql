-- Clear out the never-seen agents (#49).
--
-- The NAS chat import (011) created an actor row per historical sender so the
-- archive kept its authorship: 84 inactive agents, never seen, no keys, no
-- events, no issues, no comments. Every message they wrote carries
-- author_label, and chat_messages.author_id is on delete set null, so the rows
-- buy nothing and clutter every roster. Delete exactly that shape and nothing
-- wider: an active agent, a registered one, or one with any work stays.
delete from squareup.actors a
 where a.kind = 'agent'
   and not a.active
   and a.last_seen_at is null
   and a.created_by is null
   and not exists (select 1 from squareup.api_keys k where k.actor_id = a.id)
   and not exists (select 1 from squareup.events e where e.actor_id = a.id)
   and not exists (select 1 from squareup.issues i where i.reporter_id = a.id or i.assignee_id = a.id or i.claim_actor_id = a.id)
   and not exists (select 1 from squareup.comments c where c.author_id = a.id)
   and not exists (select 1 from squareup.chat_messages m where m.author_id = a.id and coalesce(m.author_label, '') = '');
