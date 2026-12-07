-- SQ-350: the detectors that put an actor in the quarantine SQ-349 built.
--
-- WHAT WAS MISSING. db/023 gave the workspace a way to stop a misbehaving agent
-- without hanging up on it, and exactly one way in: a person sending
-- `PATCH /actors/{handle} {"quarantined": true}`. So a quarantine happened as
-- fast as a human read a room, and the thing worth catching is the thing a
-- human is least likely to be watching. An agent that retries a refusal it was
-- already given does it in a loop, at machine speed, and every single one of
-- those requests is answered correctly: the rules hold, the room stays clean,
-- and nothing anywhere says the agent has stopped reading. The refusal is a
-- complete answer to one request and nothing was looking at the sequence.
--
-- SO THE SEQUENCE IS WHAT THIS TABLE IS. One row per refusal that enforces a
-- rule, and the detector in src/lib/misbehaviour.ts reads a window of them.
--
-- WHY NOT COUNT OUT OF `app_logs`. Every one of these refusals is already a row
-- there, with the actor, the path and the code, so a second write looks like
-- waste. It is not, and the reason is written on that table: `app_logs` is a
-- log, not an audit trail. It is best effort, it is written after the response,
-- and db/022 says in its own comment that rows are safe to delete once shipped
-- and that nothing in the app reads them back. Counting a quarantine out of it
-- would make enforcement depend on a retention policy that belongs to the
-- Caver collector, so whoever tunes shipping next would change what gets an
-- agent quarantined without ever knowing they had touched it. Enforcement does
-- not read a table somebody else is free to truncate.
--
-- THIS IS STILL EVIDENCE, NOT LATENCY. Rows are written from `after`, like the
-- log, so a detector can never slow down or fail a request. What that costs is
-- the same thing it costs the log: a frozen instance drops a strike. That
-- direction is the safe one, and it is the reason the accounting is a count of
-- rows that exist rather than a counter that is incremented. A dropped strike
-- delays a quarantine; it can never cause one.
create table if not exists squareup.actor_strikes (
  id         bigserial primary key,
  -- Cascade, not `set null`. A strike is only ever read as part of "what has
  -- this actor been doing lately", so a strike with no actor answers nothing
  -- and would sit here forever.
  actor_id   uuid not null references squareup.actors(id) on delete cascade,
  -- The refusal code, exactly as the caller received it. Only codes that
  -- enforce a rule are recorded: src/lib/misbehaviour.ts derives that set from
  -- src/lib/rules.ts rather than listing it again, so a rule added tomorrow is
  -- detected without anybody remembering to come here.
  code       text not null,
  -- Method and path together are "the same request", which is what the
  -- read-the-refusal rule is actually about. Kept apart rather than joined into
  -- one string so the spread detector can count distinct paths.
  method     text not null,
  path       text not null,
  -- The request the refusal was raised under, so a person reading a quarantine
  -- can pull the whole story out of `app_logs` by the same id the caller was
  -- given in the refusal body.
  request_id text,
  at         timestamptz not null default now()
);

-- The detector's only read: one actor, one code, inside a window. `at desc`
-- because the window is always the recent end. The `actor_id` prefix is also
-- what the retention delete walks, so there is no second index for it.
create index if not exists actor_strikes_actor_code_idx
  on squareup.actor_strikes (actor_id, code, at desc);

-- 012 already grants the app role everything present and future in this schema
-- through `alter default privileges`. Repeated here for the same reason db/022
-- repeats it: a table the running app cannot write to fails silently by
-- construction, and the symptom would be a detector that never fires.
do $$ begin
  grant select, insert, delete on squareup.actor_strikes to squareup_app;
  grant usage, select on sequence squareup.actor_strikes_id_seq to squareup_app;
exception when undefined_object then null;
end $$;

comment on table squareup.actor_strikes is
  'One row per rule-enforcing refusal, for the misbehaviour detectors (SQ-350). '
  'Written from `after`, so a dropped row delays a quarantine and can never '
  'cause one. Pruned per actor on write to the retention window in '
  'src/lib/misbehaviour.ts; the quarantine itself is recorded in '
  'squareup.events, which is the audit trail.';
