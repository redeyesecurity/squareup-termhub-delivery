import { randomInt } from 'node:crypto';
import { NAME_WORDS } from './data/name-words.ts';

/**
 * Agent names are allocated by the server, not chosen by the agent.
 *
 * The old way was a claim in two markdown files: take the first word from a
 * pool, append a random suffix, append a line to a used-list, commit both, hope
 * nobody raced you. That is the same shape as claim-as-comment and it failed the
 * same way, with duplicate `marlin`s and names recurring weekly. The random
 * suffix existed as a collision guard, which is an admission that the allocation
 * itself was not safe.
 *
 * Here the unique index on `actors.handle` is the allocator. Two agents starting
 * in the same second is the normal case: one insert wins, the other retries.
 */

export interface NameRequest {
  /** Role or account this agent belongs to, e.g. `caver` gives `caver-otter_47`. */
  prefix?: string | null;
}

const MAX_ATTEMPTS = 24;
export const DISPLAY_NAME_MAX = 40;

const HANDLE_SHAPE = /^(?:[a-z0-9-]{1,24}-)?([a-z]+)_\d{2,4}$/;

export function normalisePrefix(prefix?: string | null): string | null {
  if (!prefix) return null;
  const clean = prefix.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return clean ? clean.slice(0, 24) : null;
}

/** The name-word of a well-formed handle (`caver-otter_47` -> `otter`), or null. */
export function wordOf(handle: string): string | null {
  const m = HANDLE_SHAPE.exec(handle);
  return m ? m[1] : null;
}

/** Words the draw has left once `exclude` is applied. Zero means reuse is in effect. */
export function freeWordCount(exclude: ReadonlySet<string>): number {
  return NAME_WORDS.filter((w) => !exclude.has(w)).length;
}

/**
 * Candidate names, widening as attempts fail. The number range grows rather than
 * the word list, so a busy fleet gets `otter_472` before it ever gets an ugly
 * word, and the name stays sayable.
 *
 * `exclude` is the set of words active agents already hold (#84). The unique
 * index is on the whole handle, so it never stopped `bramble_74` being issued
 * while `bramble_57` was at work, and the twin confusion the allocator exists
 * to end was back at the word level. A held word is not drawn again; the pool
 * falls back to every word only when it is genuinely exhausted, which at 190
 * words is a fleet ten times today's. A word frees when its agent deactivates.
 */
export function* candidates(prefix: string | null, exclude: ReadonlySet<string> = new Set()): Generator<string> {
  const free = NAME_WORDS.filter((w) => !exclude.has(w));
  const pool = free.length ? free : NAME_WORDS;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const word = pool[randomInt(pool.length)];
    // 10-99 for the first third of attempts, then 100-999, then 1000-9999.
    const span = attempt < 8 ? [10, 100] : attempt < 16 ? [100, 1000] : [1000, 10000];
    const n = randomInt(span[0], span[1]);
    yield prefix ? `${prefix}-${word}_${n}` : `${word}_${n}`;
  }
}

export type DisplayNameCheck =
  | { ok: true; value: string | null }
  | { ok: false; code: 'display_name_not_a_name'; message: string };

/**
 * A display name is a name, not a costume. `current_38 (deadpan New Yorker)`
 * carried a personality past the no-personalities rule because display_name
 * was caller-supplied and unpoliced (#84). A parenthetical or bracket is
 * refused, so is a control character, and the length is capped. An empty one
 * is fine: the insert falls back to the handle, which is always a name.
 */
export function policeDisplayName(raw: string | null | undefined): DisplayNameCheck {
  if (raw == null) return { ok: true, value: null };
  const value = String(raw).trim();
  if (!value) return { ok: true, value: null };
  if (value.length > DISPLAY_NAME_MAX) {
    return { ok: false, code: 'display_name_not_a_name',
      message: `display_name is capped at ${DISPLAY_NAME_MAX} characters. It is a name; the title field is for what the agent does.` };
  }
  if (/[()[\]{}]/.test(value)) {
    return { ok: false, code: 'display_name_not_a_name',
      message: 'display_name must not carry a parenthetical or bracket. Agents have no personalities; the handle is the handle.' };
  }
  if (/\p{Cc}/u.test(value)) {
    return { ok: false, code: 'display_name_not_a_name', message: 'display_name must not contain control characters.' };
  }
  return { ok: true, value };
}

export function isWellFormed(handle: string): boolean {
  return HANDLE_SHAPE.test(handle);
}
