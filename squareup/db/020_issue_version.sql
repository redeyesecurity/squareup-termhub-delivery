-- SQ-78: concurrent edits to one issue silently lose one of them.
--
-- Reproduced on the live API before this existed. Two clients read the same
-- state, both PATCH, both get 200, and each sees ITS OWN value echoed back in
-- the response:
--
--   BEFORE  body_markdown = ''
--   client A saw: AAA written by client A     <- 200
--   client B saw: BBB written by client B     <- 200
--   AFTER   body_markdown = 'AAA written by client A'
--
-- The echo is what makes it silent rather than merely lossy: B holds a 200
-- containing its own text, which is positive confirmation of a write that did
-- not survive, and B has no way to discover otherwise.
--
-- WHY THE EXISTING LOCK DOES NOT COVER IT. updateIssue runs in a transaction
-- and takes `for update of i`, so writes are serialised WITHIN one request. A
-- lost update happens ACROSS two read-modify-write cycles, each its own
-- transaction, and row locking cannot see that. It is the same class the claim
-- endpoint already solved with an atomic compare-and-set; editing had no
-- equivalent.
--
-- WHY A COUNTER AND NOT updated_at. updated_at is maintained (the issues_touch
-- trigger) and is the obvious candidate. It is timestamptz, microsecond
-- precision, and a client that round-trips it through JS Date truncates to
-- milliseconds, so an honest client would false-409 on nearly every request.
-- An integer survives JSON, JS numbers, and any client that can add.
--
-- Backfills to 1 for every existing row, so the column is usable the moment
-- this lands rather than only for issues touched afterwards.
alter table if exists squareup.issues
  add column if not exists version integer not null default 1;

comment on column squareup.issues.version is
  'Optimistic-concurrency counter (SQ-78). Bumped on every UPDATE that changes a '
  'column. Returned by GET as the ETag and in the body; echoed by PATCH via '
  'If-Match, which 409s when it has moved.';
