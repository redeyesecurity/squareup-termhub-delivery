import { mintApiKey } from '@/lib/auth';
import { candidates, freeWordCount, normalisePrefix, policeDisplayName, wordOf } from '@/lib/agent-names';
import { q, q1, tx } from '@/lib/db';
import { logEvent } from '@/lib/model';
import { settle } from '@/lib/idempotency';

export const ACTOR_COLS = `id, kind, handle, display_name, title, avatar_hue, is_admin, active, access, created_at`;

export interface Registrar { id: string; access: 'full' | 'scoped' }

export interface RegisterInput {
  prefix?: string | null;
  display_name?: string | null;
  title?: string | null;
  avatar_hue?: number | null;
  withKey?: boolean;
}

export interface Registered { actor: Record<string, unknown>; attempts: number; key?: string; warning?: string }

/** The idempotency record to settle inside the same transaction as the work (#51). */
export interface IdemRecord { key: string; endpoint: string; actorId: string }

/** A registration refused on its input, before anything was created. */
export class RegisterRefused extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

/** Thrown inside the insert transaction when the word was taken by a concurrent registration. */
class WordHeld extends Error {
  constructor(public readonly word: string) { super(`word ${word} is held`); }
}

/** Words held by active agents; a registration draws around them (#84). */
export async function activeWords(): Promise<Set<string>> {
  const rows = await q<{ handle: string }>(`select handle from squareup.actors where kind = 'agent' and active`);
  const out = new Set<string>();
  for (const r of rows) {
    const w = wordOf(r.handle);
    if (w) out.add(w);
  }
  return out;
}

export const KEY_ONCE = 'The key is shown once. SquareUP stores only a hash and cannot show it again.';

/**
 * Allocate a name, register the agent, optionally key it. Name and actor are
 * created in the SAME insert, so there is no window in which a name is taken
 * but unregistered; the unique index on handle arbitrates the race and losing
 * it just means the next candidate.
 *
 * Reach is inherited. An agent is never born wider than whoever registered it:
 * a scoped human's agent is scoped and sees only what it is granted. Before
 * this the column default decided, and two agents registered by a scoped human
 * came out `full` (#40).
 */
export async function registerAgent(registrar: Registrar, input: RegisterInput, record?: IdemRecord): Promise<Registered | null> {
  const named = policeDisplayName(input.display_name);
  if (!named.ok) throw new RegisterRefused(named.code, named.message);
  const prefix = normalisePrefix(input.prefix);
  // Words active agents hold are drawn around (#84). The set is read once, so
  // two registrations in the same instant see the same set and could draw the
  // same free word; the lock inside the transaction is what settles that.
  const held = await activeWords();
  const free = freeWordCount(held);
  let attempts = 0;

  let out: Registered | null = null;
  for (const candidate of candidates(prefix, held)) {
    attempts++;
    const n = attempts;
    try {
      // Actor, key and idempotency record commit together. A retry that lands
      // while this runs waits on the reservation and replays this response; a
      // function killed before commit leaves nothing for a retry to duplicate.
      out = await tx(async (c) => {
        if (free > 0) {
          // Serialise on the word, transaction-scoped so it is safe behind the
          // transaction pooler, then re-check: a concurrent registration that
          // drew the same word either committed first (this one moves on) or
          // is queued behind this lock and will see this row when it commits.
          const word = wordOf(candidate)!;
          await c.q(`select pg_advisory_xact_lock(hashtext($1))`, [`squareup.name-word:${word}`]);
          const taken = await c.q1<{ handle: string }>(
            `select handle from squareup.actors where kind = 'agent' and active and handle ~ $1 limit 1`,
            [`^(?:[a-z0-9-]{1,24}-)?${word}_[0-9]{2,4}$`]);
          if (taken) throw new WordHeld(word);
        }
        const actor = await c.q1<Record<string, unknown>>(
          `insert into squareup.actors (kind, handle, display_name, title, avatar_hue, created_by, access)
           values ('agent', $1, coalesce($2,$1), $3, coalesce($4, 205), $5, $6)
           returning ${ACTOR_COLS}`,
          [candidate, named.value, input.title ?? null, input.avatar_hue ?? null,
           registrar.id, registrar.access]
        );
        let key: string | undefined;
        if (input.withKey) {
          const { plaintext, prefix: keyPrefix, hash } = mintApiKey();
          await c.q(
            `insert into squareup.api_keys (actor_id, name, prefix, key_hash, scopes, created_by)
             values ($1,$2,$3,$4,'{read,write}',$5)`,
            [actor!.id, `${actor!.handle} (issued at registration)`, keyPrefix, hash, registrar.id]);
          key = plaintext;
        }
        const payload: Registered = key ? { actor: actor!, key, attempts: n, warning: KEY_ONCE } : { actor: actor!, attempts: n };
        if (record) await settle(record.key, record.endpoint, record.actorId, 201, payload, c);
        return payload;
      });
      break;
    } catch (err) {
      // 23505 is the unique violation on handle: somebody took this name between
      // generating it and inserting it. WordHeld is the same race one level up,
      // on the word. Losing either is fine; the whole transaction rolled back,
      // record included, and the next candidate is a different draw.
      if (err instanceof WordHeld) continue;
      if ((err as { code?: string }).code !== '23505') throw err;
    }
  }
  if (!out) return null;

  const handle = String(out.actor.handle);
  await logEvent({
    actor_id: registrar.id, kind: 'actor.created', to_value: handle,
    payload: { kind: 'agent', allocated: true, attempts, prefix, access: registrar.access,
      words_free: free, word_reused: free === 0 },
  });
  if (out.key) await logEvent({ actor_id: registrar.id, kind: 'api_key.created', to_value: handle });
  return out;
}

export interface Minter { id: string; handle: string; is_admin: boolean }

/**
 * Who a signed-in human may mint a key for: themselves; anyone, if admin;
 * otherwise an AGENT they registered. Never another human, never somebody
 * else's agent. `created_by` is the authority, and it is written by
 * registration rather than by anyone remembering to be careful.
 */
export async function keyTarget(
  minter: Minter, handle: string | null | undefined,
): Promise<{ id: string; handle: string } | { error: 'forbidden' | 'actor_not_found'; message: string }> {
  if (!handle || handle.toLowerCase() === minter.handle.toLowerCase()) return { id: minter.id, handle: minter.handle };
  const target = await q1<{ id: string; handle: string; kind: string; created_by: string | null }>(
    `select id, handle, kind, created_by from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target) return { error: 'actor_not_found', message: `No actor ${handle}` };
  if (minter.is_admin) return target;
  if (target.kind === 'agent' && target.created_by === minter.id) return target;
  return {
    error: 'forbidden',
    message: 'You can mint a key for yourself or for an agent you registered. Anything else takes an admin.',
  };
}

/** The actors the "Acts as" picker offers: the same set `keyTarget` would accept. */
export function keyableActors(minter: { id: string; is_admin: boolean }) {
  return q<{ handle: string; display_name: string; kind: string }>(
    minter.is_admin
      ? `select handle, display_name, kind from squareup.actors where active order by kind, lower(handle)`
      : `select handle, display_name, kind from squareup.actors
          where active and (id = $1 or (kind = 'agent' and created_by = $1)) order by kind, lower(handle)`,
    minter.is_admin ? [] : [minter.id]);
}
