-- An agent is never wider than its registrar (#40).
--
-- Registration did not set `access`, so the column default (`full`) decided,
-- and two agents registered by a scoped human came out seeing everything. The
-- code now inherits the registrar's reach at birth and narrows a human's agents
-- when the human is narrowed; this repairs the rows that predate it. Nothing
-- is widened here, only narrowed.

update squareup.actors a
   set access = 'scoped'
  from squareup.actors r
 where a.created_by = r.id
   and a.kind = 'agent'
   and r.access = 'scoped'
   and a.access <> 'scoped';
