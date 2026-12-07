-- The forge as a first-class actor, so an issue it opens has a reporter
-- (SQ-1410, #326).
--
-- A GitHub issue opened in a work repo now files its own SquareUP ticket, and
-- `createIssue` takes a real actorId for the reporter row and the
-- `issue.created` event. A webhook route carries no credential by design
-- (webhook-route.ts), so the forge needs an actor of its own, exactly as the
-- Caver detection source got one in 027_caver_actor.sql: a system source is an
-- operator like any other here, not a null author special case.
--
-- The handle is the PROVIDER name, which is what issue-intake-receiver.ts
-- looks up, so attribution stays true when the repos move to Forgejo (SQ-10):
-- that day adds a `forgejo` row beside this one and changes no code. Only
-- `github` is seeded, because only GitHub delivers today and an actor for a
-- forge nobody uses is a name in every picker for no reason.
--
-- Idempotent: re-running migrate never creates a second one.
insert into squareup.actors (kind, handle, display_name, title, avatar_hue, is_admin, active)
select 'agent', 'github', 'GitHub', 'Forge', 212, false, true
where not exists (select 1 from squareup.actors where lower(handle) = 'github');
