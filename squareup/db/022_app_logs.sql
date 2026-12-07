-- SQ-484: the application had no logs, and the epic above it (SQ-483) wants
-- them in Caver next to the database's.
--
-- WHAT WAS THERE BEFORE. Three `console` calls in the GitHub webhook receiver,
-- all of them free prose, and nothing anywhere else. So a failure on the live
-- site could only be investigated by reproducing it: there was nothing to
-- search, nothing that said which lines belonged to the same request, and
-- nothing a collector could pull.
--
-- WHY A TABLE AND NOT JUST STDOUT. The running site is a Netlify function, so a
-- line printed there is readable only by a human in the Netlify dashboard. That
-- is the same "configured only in somebody's browser" shape this repo refuses
-- everywhere else, and it is unreachable to the collector: SQ-485 adds
-- `GET /api/v1/logs`, a cursor pull over this table, on the same contract the
-- Caver tap already uses for `squareup.events`. The stdout line is still
-- emitted, because the records worth having most are the ones raised while the
-- database is what broke.
--
-- THIS IS A LOG, NOT AN AUDIT TRAIL, AND THE DIFFERENCE IS DELIBERATE. Rows are
-- written from `after`, once the response has been sent, so logging cannot add
-- latency to a request and a failing insert cannot fail a request that
-- otherwise worked. The cost is that a frozen or killed serverless instance
-- drops the row. `squareup.events` is the audit trail and is written inside the
-- same transaction as the mutation it records; nothing that has to be provable
-- may move here.
--
-- THE CURSOR IS `id`, AND IT HAS ONE SHARP EDGE. `bigserial` numbers are handed
-- out at insert time, not at commit time, so a row with a lower id can become
-- visible after a reader has already polled past it. Each log row is its own
-- autocommit insert, which makes that window very small, but a puller that
-- treats `id > cursor` as a completeness guarantee is wrong in the same quiet
-- way the events tap is. SQ-485 owns that decision; it is written down here
-- because this is the table it will be reasoning about.
create table if not exists squareup.app_logs (
  id           bigserial primary key,
  -- The emitter always sends this, so the timestamp is when the thing happened
  -- and not when the row was written after the response. The default is only
  -- there for a row somebody inserts by hand.
  ts           timestamptz not null default now(),
  level        text not null check (level in ('debug', 'info', 'warn', 'error')),
  -- Dotted name of what happened: `request.finished`, `webhook.refused`. The
  -- field a query groups by. `message` is for the human reading one line.
  event        text not null,
  message      text,
  -- Minted at the edge, echoed to the caller as `x-request-id`, and the same on
  -- every row raised while handling one request. The reason this table exists
  -- in this shape: it is what turns a set of lines into a story.
  request_id   text,
  method       text,
  path         text,
  status       integer,
  duration_ms  integer,
  -- Both the id and the handle. The handle is what a person searches by and it
  -- survives the actor being deleted; the id is what a query joins on.
  actor_id     uuid references squareup.actors(id) on delete set null,
  actor_handle text,
  fields       jsonb not null default '{}'::jsonb
);

-- The cursor read (`where id > $1 order by id`) is served by the primary key.
-- These three are the human queries: what happened around then, everything in
-- one request, and everything that went wrong.
create index if not exists app_logs_ts_idx      on squareup.app_logs (ts desc);
create index if not exists app_logs_request_idx on squareup.app_logs (request_id) where request_id is not null;
create index if not exists app_logs_level_idx   on squareup.app_logs (level, id desc);

-- 012 already grants the app role everything present and future in this schema
-- through `alter default privileges`, so this is belt and braces. It is here
-- because a log table the running app cannot insert into fails silently by
-- construction: the insert is best effort and its error is swallowed, so the
-- symptom would be an empty table and no complaint from anywhere.
do $$ begin
  grant select, insert on squareup.app_logs to squareup_app;
  grant usage, select on sequence squareup.app_logs_id_seq to squareup_app;
exception when undefined_object then null;
end $$;

comment on table squareup.app_logs is
  'Structured application log (SQ-484). One row per record, `id` is the cursor '
  'SQ-485 pulls by. Best effort, written after the response: this is a log, not '
  'an audit trail. The audit trail is squareup.events. Rows are safe to delete '
  'once shipped, and nothing in the app reads them back.';
