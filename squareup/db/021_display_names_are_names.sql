-- 021: display_name is a name, not a costume (#84).
--
-- The field was caller-supplied and unpoliced, so `current_38 (deadpan New
-- Yorker)` carried a personality past the no-personalities rule, and four
-- automated lanes put their description in it. From 0.19.0 the API and the UI
-- refuse a parenthetical, a bracket or more than 40 characters; this brings the
-- rows that already exist under the same rule. A lane's description belongs in
-- title, so the loop agents keep theirs there. A personality is dropped, which
-- is the rule.
update squareup.actors
   set title = coalesce(nullif(title, ''), 'automated lane')
 where kind = 'agent'
   and handle like 'caver-%-loop'
   and display_name ~ '\(automated lane\)';

update squareup.actors
   set display_name = handle
 where kind = 'agent'
   and (display_name ~ '[][(){}]' or length(display_name) > 40);
