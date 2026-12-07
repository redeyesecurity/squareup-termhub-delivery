-- A dedicated role for the application, so a SquareUP bug stays a SquareUP bug.
--
-- Until now the app connected as `postgres`, the project owner, which can read
-- every schema in the shared database, including the CRM's. SquareUP's code
-- never touches those tables, but the credential was not what stopped it, only
-- the code was. After one SQL injection already (#10), that is the wrong thing
-- to be relying on, and the stakes rise the moment somebody outside the team
-- holds an account (#19).
--
-- This role can reach the `squareup` schema and nothing else. The migration
-- runner still connects as the owner, because it has to create things; the
-- running app does not.
--
-- The password is not in this file. `scripts/create-app-role.mjs` sets it from
-- Doppler and writes the connection string back; this migration only declares
-- the role and its grants, which are the part worth versioning.

do $$ begin
  create role squareup_app login;
exception when duplicate_object then null;
end $$;

-- Nothing in public. Explicit, because PUBLIC gets USAGE on public by default.
revoke all on schema public from squareup_app;
revoke all on all tables in schema public from squareup_app;
revoke all on all sequences in schema public from squareup_app;
revoke all on all functions in schema public from squareup_app;

-- Everything it needs in its own schema, present and future.
grant usage on schema squareup to squareup_app;
grant select, insert, update, delete on all tables in schema squareup to squareup_app;
grant usage, select, update on all sequences in schema squareup to squareup_app;
grant execute on all functions in schema squareup to squareup_app;
alter default privileges in schema squareup grant select, insert, update, delete on tables to squareup_app;
alter default privileges in schema squareup grant usage, select, update on sequences to squareup_app;
alter default privileges in schema squareup grant execute on functions to squareup_app;

-- The pooler needs to find the schema without a search_path, which the app
-- already handles by qualifying every table, but a sane default costs nothing.
alter role squareup_app set search_path = squareup;
