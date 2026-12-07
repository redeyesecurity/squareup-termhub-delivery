-- 042: the retro gate and the sprint-closed report (#414, SQ-1812).
--
-- Matt, 2026-11-05: "when a Sprint closes in squareup there should be a gate
-- that you can't close the Sprint until you do a retro and when the retro is
-- done and the Sprint is closed I should get an email".
--
-- THIS REVERSES THE NO-GATE NOTE IN 022. That note held that a gate gets
-- satisfied with "n/a". The gate that shipped is not "the field is non-empty":
-- every completion path asks retroGate in src/lib/sprint-retro.ts, which needs
-- 400 characters touching what shipped, what went wrong and what changes, and
-- refuses placeholders and the unfilled template. The gate lives in code, not
-- in a constraint, because the only way past it (a human admin override) has
-- to leave a `sprint.retro_gate_overridden` event with its reason, and a CHECK
-- cannot write one.
--
-- report_sent_at is the once-only stamp for the email. The sender takes it with
-- a compare-and-set (`where report_sent_at is null`) before sending, so two
-- senders racing on one sprint produce one email, and it can be given back only
-- within fifteen minutes, which is how a failed send gets retried without a
-- report that went out ever going out twice.
alter table if exists squareup.sprints
  add column if not exists report_sent_at timestamptz;

comment on column squareup.sprints.report_sent_at is
  'When the sprint-closed report email was sent (#414). Null until then. Set by '
  'POST /sprints/{id}/report-sent with a compare-and-set, never twice.';

comment on column squareup.sprints.retro is
  'The written half of the retrospective (#124): what got done, what went wrong, '
  'what changes as a result. Required to complete a sprint since #414: the gate '
  'is retroGate in src/lib/sprint-retro.ts. Writable in any state.';
