-- The Caver detection source as a first-class actor (SQ-992, part of SQ-982).
--
-- Alerts in post into a SOC room and, at high or critical, open a case. Both
-- need an author and a case reporter, and createIssue takes a real actorId. A
-- system source is an operator like any other here (actors are human or agent),
-- so Caver gets one agent actor rather than a null author_label special case.
-- This is also the first step toward SQ-1001, where agents are first-class SOC
-- operators. Idempotent: re-running migrate never creates a second one.
insert into squareup.actors (kind, handle, display_name, title, avatar_hue, is_admin, active)
select 'agent', 'caver', 'Caver', 'Detection source', 8, false, true
where not exists (select 1 from squareup.actors where lower(handle) = 'caver');
