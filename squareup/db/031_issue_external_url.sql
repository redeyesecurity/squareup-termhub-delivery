-- Deep links to the external system a case is linked to (#248, part of SQ-992).
--
-- external_ref (027/245) is the join key: "caver:<detection id>", checked on
-- every case_update before anything moves. It is not a link a person can click.
-- This column carries the actual URL, when the source system sent one, so the
-- case view can render "Open in Caver" straight to the notable, the incident,
-- or the search that produced it, without the case view having to know Caver's
-- URL shape. When the source did not send a URL, the case view falls back to
-- building one from SQUAREUP_CAVER_API_URL + the id in external_ref; this
-- column is what lets a specific link win over that guess.
alter table if exists squareup.issues
  add column if not exists external_url text;

comment on column squareup.issues.external_url is
  'Deep link into the external system named by external_ref (#248). Stamped from '
  'the detection payload''s url when a case is opened from a Caver alert '
  '(caver-receiver.ts), and updated from a case_update''s links.caver when Caver '
  'sends one and the case has none or a different one (caver-update-receiver.ts, '
  'direct SQL, not through updateIssue, to avoid a sync echo). Not secret: the '
  'case view reads it server-side and links to it directly.';
