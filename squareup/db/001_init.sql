-- SquareUP v0.1 schema. Lives in its own `squareup` schema inside the shared
-- Etairos Postgres so it can never collide with the CRM's `public` tables.
-- Applied by scripts/migrate.mjs. Idempotent.

create schema if not exists squareup;
set search_path = squareup, public;


-- ---------------------------------------------------------------------------
-- Actors: humans and agents in ONE table. Team membership, assignment, chat
-- authorship and audit trails then never special-case machines. (ai-context#117)
-- ---------------------------------------------------------------------------
create table if not exists actors (
  id            uuid primary key default gen_random_uuid(),
  kind          text not null check (kind in ('human','agent')),
  handle        text not null,
  display_name  text not null,
  email         text,
  title         text,
  avatar_hue    int  not null default 205,
  password_hash text,
  is_admin      boolean not null default false,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz
);
create unique index if not exists actors_handle_key on actors (lower(handle));
create unique index if not exists actors_email_key  on actors (lower(email)) where email is not null;

-- ---------------------------------------------------------------------------
-- Teams. Members are actors of either kind, so "assigned to a team" and
-- "an agent picks it up" are one model.
-- ---------------------------------------------------------------------------
create table if not exists teams (
  id          uuid primary key default gen_random_uuid(),
  key         text not null,
  name        text not null,
  description text,
  hue         int not null default 205,
  created_at  timestamptz not null default now()
);
create unique index if not exists teams_key_key on teams (lower(key));

create table if not exists team_members (
  team_id  uuid not null references teams(id) on delete cascade,
  actor_id uuid not null references actors(id) on delete cascade,
  role     text not null default 'member' check (role in ('lead','member')),
  primary key (team_id, actor_id)
);

-- ---------------------------------------------------------------------------
-- Projects
-- ---------------------------------------------------------------------------
create table if not exists projects (
  id              uuid primary key default gen_random_uuid(),
  key             text not null,
  name            text not null,
  description     text,
  hue             int not null default 205,
  lead_actor_id   uuid references actors(id) on delete set null,
  default_team_id uuid references teams(id) on delete set null,
  archived        boolean not null default false,
  next_number     int not null default 1,
  created_at      timestamptz not null default now()
);
create unique index if not exists projects_key_key on projects (upper(key));

-- Configurable workflow. Category drives board grouping and "is it done".
create table if not exists statuses (
  id         uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name       text not null,
  category   text not null check (category in ('todo','in_progress','done')),
  position   int  not null default 0,
  color      text not null default '#7A8AA8',
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists statuses_project_name_key on statuses (project_id, lower(name));

create table if not exists sprints (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references projects(id) on delete cascade,
  seq          int not null,
  name         text not null,
  goal         text,
  state        text not null default 'future' check (state in ('future','active','completed')),
  start_date   date,
  end_date     date,
  completed_at timestamptz,
  created_at   timestamptz not null default now()
);
create unique index if not exists sprints_project_seq_key on sprints (project_id, seq);

create table if not exists labels (
  id         uuid primary key default gen_random_uuid(),
  project_id uuid references projects(id) on delete cascade,
  name       text not null,
  color      text not null default '#29A8E0'
);
create unique index if not exists labels_scope_name_key
  on labels (coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));

create table if not exists components (
  id            uuid primary key default gen_random_uuid(),
  project_id    uuid not null references projects(id) on delete cascade,
  name          text not null,
  description   text,
  lead_actor_id uuid references actors(id) on delete set null
);
create unique index if not exists components_project_name_key on components (project_id, lower(name));

-- ---------------------------------------------------------------------------
-- Issues. epic / story / task / bug / subtask, all one table so a query can
-- span the hierarchy without a union.
-- ---------------------------------------------------------------------------
create table if not exists issues (
  id                uuid primary key default gen_random_uuid(),
  project_id        uuid not null references projects(id) on delete cascade,
  number            int  not null,
  key               text not null,
  type              text not null default 'task' check (type in ('epic','story','task','bug','subtask')),
  title             text not null,
  body_markdown     text not null default '',
  status_id         uuid not null references statuses(id),
  resolution        text,
  priority          text not null default 'medium' check (priority in ('critical','high','medium','low','trivial')),
  story_points      numeric(5,1),
  estimate_hours    numeric(7,2),
  parent_id         uuid references issues(id) on delete set null,
  epic_id           uuid references issues(id) on delete set null,
  sprint_id         uuid references sprints(id) on delete set null,
  team_id           uuid references teams(id) on delete set null,
  assignee_id       uuid references actors(id) on delete set null,
  reporter_id       uuid references actors(id) on delete set null,
  -- the lock GitHub never had: atomic compare-and-set, optional lease
  claim_actor_id    uuid references actors(id) on delete set null,
  claim_at          timestamptz,
  claim_expires_at  timestamptz,
  start_date        date,
  due_date          date,
  rank              double precision not null default 0,
  external_ref      text,
  resolved_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists issues_key_key on issues (upper(key));
create unique index if not exists issues_project_number_key on issues (project_id, number);
create index if not exists issues_status_idx   on issues (status_id);
create index if not exists issues_sprint_idx   on issues (sprint_id);
create index if not exists issues_epic_idx     on issues (epic_id);
create index if not exists issues_parent_idx   on issues (parent_id);
create index if not exists issues_assignee_idx on issues (assignee_id);
create index if not exists issues_team_idx     on issues (team_id);
create index if not exists issues_claim_idx    on issues (claim_actor_id);
create index if not exists issues_search_idx   on issues using gin (to_tsvector('english', title || ' ' || body_markdown));

create table if not exists issue_labels (
  issue_id uuid not null references issues(id) on delete cascade,
  label_id uuid not null references labels(id) on delete cascade,
  primary key (issue_id, label_id)
);

create table if not exists issue_components (
  issue_id     uuid not null references issues(id) on delete cascade,
  component_id uuid not null references components(id) on delete cascade,
  primary key (issue_id, component_id)
);

create table if not exists issue_watchers (
  issue_id uuid not null references issues(id) on delete cascade,
  actor_id uuid not null references actors(id) on delete cascade,
  primary key (issue_id, actor_id)
);

-- blocked_on is machine-readable on purpose: an agent asks "what is not blocked"
-- in one query instead of parsing prose.
create table if not exists issue_links (
  id         uuid primary key default gen_random_uuid(),
  from_id    uuid not null references issues(id) on delete cascade,
  to_id      uuid not null references issues(id) on delete cascade,
  type       text not null check (type in ('blocks','relates','duplicates','causes')),
  created_by uuid references actors(id) on delete set null,
  created_at timestamptz not null default now(),
  check (from_id <> to_id)
);
create unique index if not exists issue_links_uniq on issue_links (from_id, to_id, type);
create index if not exists issue_links_to_idx on issue_links (to_id);

-- ---------------------------------------------------------------------------
-- Code links + inbound VCS events. URL is the minimum, so any VCS works today;
-- provider + external_ref is what makes the cross-link sync possible.
-- ---------------------------------------------------------------------------
create table if not exists code_links (
  id           uuid primary key default gen_random_uuid(),
  issue_id     uuid not null references issues(id) on delete cascade,
  url          text not null,
  kind         text not null default 'other' check (kind in ('commit','pr','issue','branch','other')),
  provider     text not null default 'other' check (provider in ('github','forgejo','gitlab','other')),
  external_ref text,
  title        text,
  state        text not null default 'unknown' check (state in ('open','merged','closed','unknown')),
  created_by   uuid references actors(id) on delete set null,
  created_at   timestamptz not null default now()
);
create unique index if not exists code_links_issue_url_key on code_links (issue_id, url);
create index if not exists code_links_ref_idx on code_links (provider, external_ref);

create table if not exists webhook_events (
  id           uuid primary key default gen_random_uuid(),
  provider     text not null,
  event        text,
  delivery_id  text,
  payload      jsonb not null,
  applied_to   uuid references issues(id) on delete set null,
  result       text,
  received_at  timestamptz not null default now()
);
create index if not exists webhook_events_recv_idx on webhook_events (received_at desc);

-- ---------------------------------------------------------------------------
-- Comments, attachments (hard 5 MB cap: SquareUP is not a document store)
-- ---------------------------------------------------------------------------
create table if not exists comments (
  id            uuid primary key default gen_random_uuid(),
  issue_id      uuid not null references issues(id) on delete cascade,
  author_id     uuid not null references actors(id) on delete cascade,
  body_markdown text not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists comments_issue_idx on comments (issue_id, created_at);

create table if not exists attachments (
  id           uuid primary key default gen_random_uuid(),
  issue_id     uuid not null references issues(id) on delete cascade,
  filename     text not null,
  content_type text not null default 'application/octet-stream',
  size_bytes   bigint not null check (size_bytes <= 5242880),
  data         bytea not null,
  uploaded_by  uuid references actors(id) on delete set null,
  created_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Events: every mutation. Audit trail, activity feed, and the shape that gets
-- shipped to a Caver `dev_workflow` index.
-- ---------------------------------------------------------------------------
create table if not exists events (
  id         bigserial primary key,
  issue_id   uuid references issues(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  actor_id   uuid references actors(id) on delete set null,
  kind       text not null,
  field      text,
  from_value text,
  to_value   text,
  payload    jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists events_issue_idx   on events (issue_id, created_at desc);
create index if not exists events_project_idx on events (project_id, created_at desc);
create index if not exists events_created_idx on events (created_at desc);

-- ---------------------------------------------------------------------------
-- Chat, unified with the ticket model: a message can BE about a ticket.
-- ---------------------------------------------------------------------------
create table if not exists chat_rooms (
  id          uuid primary key default gen_random_uuid(),
  key         text not null,
  name        text not null,
  topic       text,
  scoped      boolean not null default false,
  created_at  timestamptz not null default now()
);
create unique index if not exists chat_rooms_key_key on chat_rooms (lower(key));

create table if not exists chat_messages (
  id            bigserial primary key,
  room_id       uuid not null references chat_rooms(id) on delete cascade,
  author_id     uuid references actors(id) on delete set null,
  author_label  text,
  body_markdown text not null,
  issue_id      uuid references issues(id) on delete set null,
  mentions      text[] not null default '{}',
  created_at    timestamptz not null default now()
);
create index if not exists chat_messages_room_idx on chat_messages (room_id, id desc);

-- ---------------------------------------------------------------------------
-- API keys. Agents authenticate with these; the secret is only ever stored
-- as a sha256 hash, the prefix exists so a human can tell keys apart.
-- ---------------------------------------------------------------------------
create table if not exists api_keys (
  id           uuid primary key default gen_random_uuid(),
  actor_id     uuid not null references actors(id) on delete cascade,
  name         text not null,
  prefix       text not null,
  key_hash     text not null unique,
  scopes       text[] not null default '{read,write}',
  created_by   uuid references actors(id) on delete set null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);
create index if not exists api_keys_actor_idx on api_keys (actor_id);

-- ---------------------------------------------------------------------------
-- Housekeeping
-- ---------------------------------------------------------------------------
create or replace function touch_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end $$ language plpgsql;

drop trigger if exists issues_touch on issues;
create trigger issues_touch before update on issues
  for each row execute function touch_updated_at();

drop trigger if exists comments_touch on comments;
create trigger comments_touch before update on comments
  for each row execute function touch_updated_at();

-- Nothing in this schema is reachable through PostgREST; all access is via the
-- app's server routes on a direct connection. Belt and braces anyway.
revoke all on schema squareup from anon, authenticated;
