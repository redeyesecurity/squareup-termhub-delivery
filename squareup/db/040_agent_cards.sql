-- The qualification card an agent earns before it is given authority
-- (SQ-1514, part of SQ-1513).
--
-- WHAT WAS MISSING. SquareUP issues an agent a credential carrying its
-- creator's full reach the second it is registered, and that is the whole of
-- the ACCESS gate: is this key valid, and what may its holder see. Nothing
-- anywhere records whether the agent was ever tested, whether anyone drilled
-- stopping it, what it does when it loses the plot, or which human is on the
-- hook for it. So entitlement is a property of whoever registered the agent and
-- never a property of the agent, and the gate can only ask "is this key valid",
-- never "is this agent qualified for this".
--
-- EVIDENCE, NOT CHECKBOXES. Each of the four lines carries a pointer and a
-- timestamp rather than a boolean. This repo's recurring failure is a rule that
-- reads as enforced and is not: claim-as-comment produced duplicate builds, a
-- verbal merge hold leaked five times in one night, and src/lib/rules.ts now
-- marks every rule enforced or convention for exactly that reason. A boolean
-- `tested: true` is the same mistake one layer down. It is a claim, it is
-- unfalsifiable after the fact, and the first person to need it is the person
-- asking why an agent did something, which is the worst moment to discover the
-- row means nothing.
--
-- WHY A CARD EXPIRES. Qualification decays: the model changes under the agent,
-- its prompt changes, the environment it was tested against changes. A card
-- with no expiry records that an agent was once fit and says nothing about
-- whether it is fit now, and nothing would ever make anybody look again.
--
-- An expired card is NOT a revoked one, and the distinction is the same one
-- src/lib/rules.ts had to write down about the claim lease: takeable is not
-- released. An expired card still says who the operator is, still says what was
-- tested and when, and is still the thing you read in an incident. What expiry
-- removes is the AUTHORITY, nothing else. So there is no "expired" status
-- column: expiry is a comparison against `expires_at`, computed at read time by
-- src/lib/agent-card.ts, and a clock that cannot be read must never silently
-- read as qualified.
--
-- WHY AUTHORITY IS NOT A COLUMN HERE. It is derived from the card by
-- `authorityFor()`, never stored beside it. Storing both means they can
-- disagree, and the disagreement is silent: the card would say expired while
-- the authority column still said `operate`, and every read of the fast column
-- would be wrong. db/023 made the same call for the opposite reason (quarantine
-- is its own column because folding it into `access` would silently WIDEN a
-- scoped actor), and the rule underneath both is the same one: a thing is
-- stored once, in the place that owns it.
create table if not exists squareup.agent_cards (
  -- One current card per agent, so the primary key is the actor. A card is not
  -- a log: superseding one is an update, and what happened to the previous one
  -- is in squareup.events, which is the audit trail. Cascade, because a card
  -- for a deleted actor answers nothing.
  actor_id uuid primary key references squareup.actors(id) on delete cascade,

  -- 1. PERFORMS AS AGREED IN A TEST ENVIRONMENT.
  -- `tested_ref` is a ticket key, a PR URL or a run id: the thing somebody can
  -- open. Not null, because a test with nothing to open is a sentence.
  tested_at          timestamptz not null,
  tested_ref         text not null,

  -- 2. DRILLS BEFORE AUTHORITY.
  -- The rehearsal, not the test: the agent was put through the thing going
  -- wrong before it was trusted with the thing going right. `drilled_what`
  -- says which drill, in a line, so an operator reading the card knows whether
  -- the drill covers what the agent is now being asked to do.
  drilled_at         timestamptz not null,
  drilled_what       text not null,

  -- 3. A TESTED SAFE STATE.
  -- What the agent does when it loses the plot: stops and posts, hands the
  -- claim back, reverts the worktree. Declared AND exercised, which is why
  -- there are two columns and not one: an undrilled safe state is a paragraph,
  -- and the only way to find out it was wrong is the incident.
  safe_state         text not null,
  safe_state_tested_at timestamptz not null,

  -- 4. A NAMED OPERATOR WHO CAN STOP IT.
  -- A human actor, enforced in src/lib/agent-card.ts rather than here because
  -- the kind lives on another table, and `restrict` rather than `set null`:
  -- a card whose operator column went null would still read as a valid card
  -- with nobody on the hook, which is the one state this column exists to make
  -- impossible. Deactivating the human is the supported path; it leaves the
  -- row, and the card reads as unoperated because the join says so.
  operator_id        uuid not null references squareup.actors(id) on delete restrict,

  -- WHAT THE CARD ENTITLES. The consequential action kinds this agent may
  -- REQUEST (a human still approves each one; see db/028). Empty array is the
  -- normal case and means a carded agent that holds no consequential authority,
  -- which is a real and common state, not a broken card.
  --
  -- Not a foreign key to an action-kinds table because there is none: the
  -- closed set lives in src/lib/consequential-action.ts and is pinned against
  -- db/028's CHECK by scripts/enum-parity-check.mjs. A text[] with no
  -- constraint would let a typo sit here looking like an entitlement, so the
  -- CHECK below repeats the set deliberately, and the parity check is what
  -- stops the two drifting.
  scope_actions      text[] not null default '{}'::text[],
  constraint agent_cards_scope_actions_known check (
    scope_actions <@ array['isolate_host','block_account','close_case','run_playbook']::text[]
  ),

  -- Provenance and the clock.
  issued_by          uuid not null references squareup.actors(id) on delete restrict,
  issued_at          timestamptz not null default now(),
  expires_at         timestamptz not null,

  -- Revocation: one write by the operator, effective immediately. This is "a
  -- named operator who can stop it" made real. It is deliberately NOT key
  -- revocation or deactivation, for the reason db/023 gives about quarantine:
  -- both of those end the conversation at the moment somebody wants to have
  -- one. Revoking a card drops the agent's authority and leaves it logged in,
  -- reading, and able to answer for itself.
  revoked_at         timestamptz,
  revoked_by         uuid references squareup.actors(id) on delete set null,
  revoke_reason      text,

  -- An expiry that precedes issue is a card that was never valid for a moment,
  -- which is always a mistake at the call site rather than an intent.
  constraint agent_cards_expiry_after_issue check (expires_at > issued_at)
);

-- The operator's "what am I on the hook for" list, and the only query besides
-- the per-actor primary-key read.
create index if not exists agent_cards_operator_idx on squareup.agent_cards (operator_id);

-- The renewal sweep's read: which live cards are running out. Partial, because
-- a revoked card is never chased for renewal.
create index if not exists agent_cards_expiry_idx on squareup.agent_cards (expires_at)
  where revoked_at is null;

-- Repeated defensively, the same reasoning db/025 and db/028 give: 012 already
-- grants the app role everything present and future in this schema through
-- `alter default privileges`, and a table the running app cannot write to fails
-- silently by construction. The symptom here would be an agent that can never
-- be carded, which reads as the feature not existing.
do $$ begin
  grant select, insert, update on squareup.agent_cards to squareup_app;
exception when undefined_object then null;
end $$;

comment on table squareup.agent_cards is
  'The qualification an agent earns before it is given authority (SQ-1514): '
  'tested, drilled, a tested safe state, and a named human who can stop it. '
  'Authority is DERIVED from this row by src/lib/agent-card.ts and never stored '
  'beside it. Issue, revocation and expiry-relevant changes are recorded in '
  'squareup.events, which is the audit trail.';
