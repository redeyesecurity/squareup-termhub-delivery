import { q1, tx } from './db';
import { issueKeysIn } from './issue-chat-mirror';
import { mirrorChatToIssues } from './model';
import { touchPresence } from './rooms';

const MENTION = /@([a-zA-Z0-9_-]{2,40})/g;

export interface PostedMessage {
  id: number | string; room_id: string; author_id: string | null; author_label: string | null;
  body_markdown: string; issue_id: string | null; mentions: string[]; created_at: string;
}

/**
 * Write one line into a room as `actorId`: the row, its mentions, the ticket it
 * names, the issue-side mirror (SQ-863) and the poster's presence.
 *
 * The caller has already decided the write is allowed (guard, room scope,
 * archive, chatGuard) and writes its own audit row, because only the caller
 * knows who asked. Shared by POST /chat/rooms/{room}/messages and dispatch
 * (#443), so a dispatched agent's `@fleet` line is the same kind of row a
 * typed one is, mirror included, rather than a second insert that drifts.
 */
export async function insertRoomMessage(input: {
  room: string;
  roomId: string;
  actorId: string;
  md: string;
  explicitKey?: string | null;
  authorLabel?: string | null;
}): Promise<{ message: PostedMessage; refKey: string | null }> {
  const { room, roomId, actorId, md } = input;
  const mentions = Array.from(new Set(Array.from(md.matchAll(MENTION)).map((m) => m[1].toLowerCase())));
  const keys = issueKeysIn(md, input.explicitKey ?? undefined);
  const refKey = keys[0] ?? null;
  let issueId: string | null = null;
  if (refKey) {
    issueId = (await q1<{ id: string }>(`select id from squareup.issues where upper(key) = upper($1)`, [refKey]))?.id ?? null;
  }

  const message = await tx(async (db) => {
    const row = await db.q1<PostedMessage>(
      `insert into squareup.chat_messages (room_id, author_id, author_label, body_markdown, issue_id, mentions)
       values ($1,$2,$3,$4,$5,$6) returning *`,
      [roomId, actorId, input.authorLabel ?? null, md, issueId, mentions]);
    if (!row) throw new Error('chat_messages insert returned no row');
    await mirrorChatToIssues(db, {
      room, messageId: row.id, body: md, actorId,
      explicitKey: input.explicitKey ?? null, createdAt: row.created_at,
    });
    return row;
  });
  await touchPresence(roomId, actorId, { posted: true });
  return { message, refKey };
}
