-- SQ-485: the cursor `GET /api/v1/logs` pulls by needs one thing the table did
-- not have, which is when the DATABASE wrote the row.
--
-- THE EDGE 022 HANDED THIS TICKET. `bigserial` numbers are handed out at insert
-- time, not at commit time, so a row with a lower id can become visible after a
-- reader has already polled past it. A puller that reads to `max(id)` and moves
-- its cursor there loses that row for good: the next poll asks for `id >
-- cursor` and the row is behind it. Nothing errors, nothing is missing from any
-- query a human runs, and the only symptom is a gap in a lake somewhere else.
--
-- WHY `ts` COULD NOT ANSWER IT. `ts` is stamped by the emitter when the thing
-- happened, and the row is inserted from `after`, once the response has been
-- sent. Those are not the same moment and they are not even in the same order:
-- a record raised at the start of a slow request is inserted after one raised
-- at the end of a fast request that started later, so `ts` and `id` disagree
-- about which row came first. A horizon computed from `ts` would hold back the
-- wrong rows and let through exactly the ones it meant to wait for.
--
-- SO THE COLUMN IS WRITTEN BY POSTGRES, NOT BY THE APP. `clock_timestamp()` is
-- evaluated while the row is being formed, microseconds from the `nextval` that
-- assigns the id, which makes it the one value on the row that runs in the same
-- order as the id. The route reads a horizon off it: the highest id whose write
-- began longer ago than the settle window, which is the last id an insert still
-- in flight could not be sitting behind. See `src/lib/logs.ts` for the window
-- and what it does and does not promise.
--
-- It is also worth having on its own. The gap between `ts` and `wrote_at` is
-- the "written after the response" design made visible: when it widens, rows
-- are queueing behind something, and until now that was invisible.
--
-- This rewrites the table, because a volatile default is evaluated per row
-- rather than stored in the catalogue. `app_logs` is days old and small; the
-- rows that already exist get the migration's own clock, which is wrong by
-- exactly as much as it is uninteresting and settles within the first window.
alter table squareup.app_logs
  add column if not exists wrote_at timestamptz not null default clock_timestamp();

-- No index. The horizon is `where wrote_at <= $1 order by id desc limit 1`,
-- which walks the primary key backwards from the newest row and stops at the
-- first one old enough: that is the handful of rows written inside the settle
-- window, never the table. An index on `wrote_at` would be a second write on
-- every log row to serve a read that already stops after a few tuples.

comment on column squareup.app_logs.wrote_at is
  'When Postgres wrote the row, as opposed to `ts`, when the thing happened '
  '(SQ-485). Runs in the same order as `id`, which `ts` does not, so it is what '
  'the cursor pull computes its settle horizon from. The gap between the two is '
  'how long the row waited behind the response it was logging.';
