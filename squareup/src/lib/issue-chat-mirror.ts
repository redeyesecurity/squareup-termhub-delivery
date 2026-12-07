/**
 * Issue-linked chat, copied onto the ticket at post time (SQ-863).
 *
 * The room already stores `issue_id` on a message, but that link is
 * one-directional and dies with the room. Retention will age the room out;
 * the issue is the record. So a post that names a ticket writes a
 * `chat.message` event carrying its own copy of the text, author and
 * timestamp. Activity and `GET /issues/{key}/messages` read those events.
 * They never join `chat_messages`.
 *
 * Deletion of the room message deletes the copies (a paste of a secret must
 * not outlive the redaction). An edit does not, because the record is what
 * was said at the time.
 *
 * #sandbox is exempt: nothing there means anything, and mirroring it would
 * write test posts onto real tickets. The name is the same string
 * `chat-guard.ts` uses; the check pins both so they cannot drift.
 */
export const SANDBOX_ROOM = 'sandbox';

export const CHAT_MESSAGE_EVENT = 'chat.message';

/** The same shape the room uses to auto-link. Lower-case keys do not match. */
export const ISSUE_REF = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;

const KEY = /^[A-Z][A-Z0-9]{1,9}-\d+$/;

/**
 * Every ticket a message is about: the explicit `issue_key` if sent, then
 * every `PROJ-123` in the body, unique, first-seen order, upper-cased.
 *
 * Taking only the first match is the silent defect this exists to close: a
 * line naming two tickets would land on one and vanish from the other.
 */
export function issueKeysIn(body: string, explicitKey?: string | null): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined | null) => {
    if (!raw) return;
    const k = raw.toUpperCase();
    if (!KEY.test(k) || seen.has(k)) return;
    seen.add(k);
    keys.push(k);
  };
  add(explicitKey);
  for (const m of body.matchAll(ISSUE_REF)) add(m[1]);
  return keys;
}

export function roomMirrorsToIssues(room: string): boolean {
  return room.toLowerCase() !== SANDBOX_ROOM;
}

export function chatMirrorPayload(input: {
  room: string;
  messageId: string | number;
  body: string;
  createdAt: string;
}): { room: string; message_id: string; body_markdown: string; created_at: string } {
  return {
    room: input.room,
    message_id: String(input.messageId),
    body_markdown: input.body,
    created_at: input.createdAt,
  };
}

/** Edits rewrite the room line, not the issue record. Pinned so a later PATCH cannot quietly start doing both. */
export const EDIT_UPDATES_MIRROR = false;
