import { randomBytes } from 'node:crypto';
import { q, q1 } from './db';
import { shareCeiling, shareFloor } from './share-window';

export const SHARE_TOKEN_BYTES = 32;

export function mintShareToken(): string {
  return randomBytes(SHARE_TOKEN_BYTES).toString('base64url');
}

export interface ResolvedShare {
  id: string;
  room_id: string;
  room_key: string;
  room_name: string;
  room_topic: string | null;
  label: string | null;
  min_seq: string;
  max_seq: string | null;
  expires_at: string | null;
}

/**
 * Resolve a public share token. Returns null for unknown, revoked or expired,
 * with no distinction between them: a probe should learn nothing from the
 * difference.
 */
export async function resolveShare(token: string): Promise<ResolvedShare | null> {
  if (!token || token.length < 20) return null;
  const row = await q1<ResolvedShare>(
    `select s.id, s.room_id, s.label, s.min_seq, s.max_seq, s.expires_at,
            r.key as room_key, r.name as room_name, r.topic as room_topic
       from squareup.chat_share_links s
       join squareup.chat_rooms r on r.id = s.room_id
      where s.token = $1
        and s.revoked_at is null
        and (s.expires_at is null or s.expires_at > now())`,
    [token]
  );
  return row ?? null;
}

export async function noteShareView(id: string) {
  await q(
    `update squareup.chat_share_links set view_count = view_count + 1, last_viewed_at = now() where id = $1`,
    [id]
  ).catch(() => {});
}

/** Messages a share link may see: its room only, never below its floor, never above its ceiling. */
export async function shareMessages(share: ResolvedShare, since: unknown = 0, limit = 200) {
  return q(
    `select m.id, m.body_markdown, m.created_at,
            coalesce(a.handle, m.author_label, 'archive') as handle, coalesce(a.display_name, m.author_label, 'archive') as display_name, coalesce(a.kind, 'agent') as actor_kind, coalesce(a.avatar_hue, 205) as avatar_hue,
            i.key as issue_key
       from squareup.chat_messages m
       left join squareup.actors a on a.id = m.author_id
       left join squareup.issues i on i.id = m.issue_id
      where m.room_id = $1 and m.id > $2 and ($3::bigint is null or m.id <= $3::bigint)
      order by m.id
      limit $4`,
    [share.room_id, shareFloor(share, since), shareCeiling(share), Math.min(limit, 500)]
  );
}
