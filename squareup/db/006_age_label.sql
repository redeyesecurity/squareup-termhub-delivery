-- "held 3d with no activity" reads better than a timestamp in a handoff line,
-- and doing it in SQL keeps the read model a single query.
create or replace function squareup.age_label(ts timestamptz) returns text as $$
declare mins int;
begin
  if ts is null then return 'a while'; end if;
  mins := greatest(0, extract(epoch from (now() - ts))::int / 60);
  if mins < 60 then return mins || 'm'; end if;
  if mins < 60 * 48 then return (mins / 60) || 'h'; end if;
  return (mins / 1440) || 'd';
end $$ language plpgsql stable;
