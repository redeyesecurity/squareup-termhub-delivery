// EXTENSION IS REQUIRED, not style: see db.ts's own comment (SQ-809),
// scripts/strip-mode-check.mjs guards it in CI.
import { q1 } from './db.ts';

export interface ResolvedIssueKey {
  id: string;
  /** The issue's CURRENT key, which may differ from the key that was asked for. */
  key: string;
  /** The key that was asked for, when it only resolved through an alias; null on a direct hit. */
  movedFrom: string | null;
}

/**
 * Resolve a key to the issue it currently names, following an old key through
 * `issue_key_aliases` when it no longer resolves directly (#285, SQ-885,
 * SQ-1298).
 *
 * Every reader that looks an issue up by key routes through this (or through
 * `issueContext`/`getIssue` in api.ts/model.ts, which call it), so a moved
 * ticket's old key keeps answering instead of turning into a 404 the day it
 * moves: chat messages, PR bodies and autolinks already reference the key
 * that existed when they were written, and none of them get rewritten by a
 * move.
 *
 * Direct match first, alias second, deliberately never the other way: a key
 * is never both an issue's live key and an alias at once (the alias insert in
 * `issue-move.ts` fires the moment the row stops being live), but checking
 * direct first costs nothing extra on the common case and never risks an
 * alias shadowing a live key if that invariant is ever violated by a bug.
 */
export async function resolveIssueKey(key: string): Promise<ResolvedIssueKey | null> {
  const direct = await q1<{ id: string; key: string }>(
    `select id, key from squareup.issues where upper(key) = upper($1)`, [key]
  );
  if (direct) return { id: direct.id, key: direct.key, movedFrom: null };

  const alias = await q1<{ id: string; key: string }>(
    `select i.id, i.key
       from squareup.issue_key_aliases a
       join squareup.issues i on i.id = a.issue_id
      where a.old_key = upper($1)`,
    [key]
  );
  if (!alias) return null;
  return { id: alias.id, key: alias.key, movedFrom: key.toUpperCase() };
}
