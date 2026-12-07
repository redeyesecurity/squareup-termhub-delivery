-- Per-action approval primitive for consequential SOC actions (SQ-1001, part of SQ-982).
--
-- Matt decided (2026-09-15): agents run SOC operations, but a consequential
-- action (isolate a host, block an account, close a case, run a playbook) needs
-- a human to sign off. This is the record of that request and its decision. It
-- ships UNWIRED: nothing executes an approved action yet, the same order
-- quarantine landed (the table and the refusal before any detector called them).
--
-- The decision is a compare-and-set on status, the same shape claimIssue uses:
-- `update ... where status = 'pending'` is what makes a decided action
-- undecidable again, in the database rather than in a read-then-write race.
create table if not exists squareup.pending_actions (
  id            uuid primary key default gen_random_uuid(),
  issue_id      uuid not null references squareup.issues(id) on delete cascade,
  requested_by  uuid not null references squareup.actors(id) on delete cascade,
  action_kind   text not null check (action_kind in ('isolate_host','block_account','close_case','run_playbook')),
  params        jsonb not null default '{}'::jsonb,
  reason        text,
  status        text not null default 'pending' check (status in ('pending','approved','denied','expired')),
  decided_by    uuid references squareup.actors(id) on delete set null,
  decided_at    timestamptz,
  decision_note text,
  expires_at    timestamptz not null default (now() + interval '60 minutes'),
  created_at    timestamptz not null default now()
);

create index if not exists pending_actions_status_idx on squareup.pending_actions (status, created_at desc);
create index if not exists pending_actions_requested_by_idx on squareup.pending_actions (requested_by);

-- Repeated defensively, the same reasoning db/025 gives: a table the running app
-- cannot write to fails silently by construction.
grant select, insert, update on squareup.pending_actions to squareup_app;
