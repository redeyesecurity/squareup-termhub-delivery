-- Admin-managed accounts. There is no self-registration in SquareUP and there
-- is not going to be: an admin creates the account, the app mints a one-time
-- password, and the person changes it on first sign-in.

alter table squareup.actors add column if not exists must_change_password boolean not null default false;
alter table squareup.actors add column if not exists created_by            uuid references squareup.actors(id) on delete set null;
alter table squareup.actors add column if not exists deactivated_at        timestamptz;
alter table squareup.actors add column if not exists password_set_at       timestamptz;

-- Anyone who already has a password keeps it; only new accounts are forced.
update squareup.actors set password_set_at = coalesce(password_set_at, created_at)
 where password_hash is not null and password_set_at is null;
