-- 022: a sprint retrospective lives on the sprint (#124).
--
-- Matt: "make sure we have post sprint notes follow up... so that way you can
-- review previous sprints. I remember doing this inside jira but I had to use
-- confluence and kind of write it up as a lessons learned, this is what we got
-- done, quick overview. It'd be nice if I could have this built in to SquareUP."
--
-- The Jira plus Confluence split is the failure being fixed: the numbers lived
-- in the tracker, the lessons lived in a wiki, and the wiki went stale because
-- nothing tied a page to a sprint. Two columns on `sprints` remove the second
-- system entirely.
--
-- WHY A STORED SNAPSHOT AND NOT A VIEW. Completing a sprint MOVES its unfinished
-- items out, into the next sprint or back to the backlog. From that moment
-- `where sprint_id = X` returns only the items that finished, so anything
-- computed on read reports every completed sprint as having delivered
-- everything it held. Committed-versus-completed, the one number a retro exists
-- to record, is precisely the one that cannot be recovered after the fact. The
-- complete endpoint therefore gathers the facts BEFORE the move and writes them
-- here. A live computation still exists for a running sprint and for sprints
-- closed before this shipped, and the API labels which one a reader is seeing.
--
-- NO STATE CONSTRAINT, ON PURPOSE. A retro is writable while a sprint is
-- active, because you learn the lesson on the morning it happens and not at
-- 6pm, and it stays writable after completion. There is deliberately no check
-- that ties `retro` to `state = 'completed'`, and deliberately no gate that
-- blocks completion on a missing retro: a gate that stops a sprint closing at
-- 11pm gets satisfied with the word "n/a", which destroys the record rather
-- than creating one. The hourly board-hygiene post to #main raises a completed
-- sprint with no retro instead.
alter table if exists squareup.sprints
  add column if not exists retro            text,
  add column if not exists retro_stats      jsonb,
  add column if not exists retro_updated_at timestamptz,
  add column if not exists retro_author_id  uuid references squareup.actors(id) on delete set null;

comment on column squareup.sprints.retro is
  'The written half of the retrospective (#124): what got done, what went wrong, '
  'what changes as a result. One free-text field rather than three, because a '
  'three-box template is the shape retros stop getting written in. Writable in '
  'any state.';

comment on column squareup.sprints.retro_stats is
  'The derived half (#124), snapshotted by POST /sprints/{id}/complete BEFORE '
  'unfinished work is moved out. Shape is RetroStats in src/lib/sprint-retro.ts. '
  'Null means no snapshot, and the reader computes live and says so.';

-- Reading a project's history is "the completed sprints, newest first", and
-- that is the only query this adds.
create index if not exists sprints_project_completed_idx
  on squareup.sprints (project_id, completed_at desc)
  where state = 'completed';

-- ---------------------------------------------------------------------------
-- Move the interim retro out of `goal`.
--
-- The 2026-08-28 retro was written into the `goal` of that day's two completed
-- sprints, because there was nowhere else to put it. `goal` is what a sprint
-- set out to do and `retro` is what happened, so leaving it there would make
-- every future sprint's goal ambiguous and leaving it in both would leave two
-- copies to drift apart.
--
-- Narrow by construction: the completed sprints named for that one day, which
-- is the exact set the interim retro was written into and nothing else. There
-- is deliberately no length or shape test on the text: guessing "this looks
-- like prose, so it is a retro" would silently leave a short retro sitting in
-- `goal` and call the job done, and a short retro is still a retro.
--
-- Nothing is deleted. `retro` is only written where it is currently empty, so
-- re-running this cannot overwrite a real retro, and a second run is a no-op.
-- ---------------------------------------------------------------------------
update squareup.sprints
   set retro            = goal,
       goal             = null,
       retro_updated_at = coalesce(completed_at, now())
 where state = 'completed'
   and name like '%2026-08-28%'
   and goal is not null
   and btrim(goal) <> ''
   and (retro is null or btrim(retro) = '');
