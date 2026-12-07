-- SQ-863: issue-linked chat is copied onto the ticket at post time, as a
-- `chat.message` event. Retention will age the room out; the issue is the
-- record. The copy lives in `events.payload` (`room`, `message_id`,
-- `body_markdown`, `created_at`) so activity and GET /issues/{key}/messages
-- never join `chat_messages`.
--
-- Deleting the room message deletes those events, by `message_id`. This index
-- is how that delete finds them without a seq scan of the audit trail. Partial
-- on kind so it does not tax every other event.
--
-- Forward-only: nothing is backfilled. Matt, 2026-09-01: the NAS import is
-- not worth keeping, and effort spent preserving it is waste.

create index if not exists events_chat_message_idx
  on squareup.events ((payload->>'message_id'))
  where kind = 'chat.message';
