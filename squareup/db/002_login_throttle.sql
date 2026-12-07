-- Password guessing is the one thing worth attacking on the dashboard, and a bot
-- challenge was never the control for it. The Cloudflare zone is on Pro, which
-- caps a zone at two rate-limiting rules and both are already spent on crm and
-- speech, so the throttle lives here instead. That is the better home anyway:
-- it survives a plan change, an origin move, or the edge being bypassed.

create table if not exists squareup.login_attempts (
  id         bigserial primary key,
  identifier text not null,
  ip         text not null,
  ok         boolean not null,
  created_at timestamptz not null default now()
);
create index if not exists login_attempts_ip_idx    on squareup.login_attempts (ip, created_at desc);
create index if not exists login_attempts_ident_idx on squareup.login_attempts (lower(identifier), created_at desc);
