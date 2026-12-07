import { q, q1 } from './db';

type Runner = { q: (t: string, p?: unknown[]) => Promise<unknown[]> };

/**
 * Make a POST safe to retry.
 *
 * A client that retries a request whose response was lost must not cause the
 * work to happen twice. Agents retry on a network blip as a matter of course, so
 * an endpoint that creates something and is not idempotent will quietly produce
 * duplicates: 24 registrations once produced 30 agents exactly this way.
 *
 * The caller sends `Idempotency-Key: <something unique to the attempt>`. The
 * first request does the work and stores its response; every retry with the same
 * key gets that stored response back, byte for byte, without repeating it.
 */

export const IDEMPOTENCY_HEADER = 'idempotency-key';
const MAX_KEY_LENGTH = 200;

export function idempotencyKey(req: Request): string | null {
  const raw = req.headers.get(IDEMPOTENCY_HEADER);
  if (!raw) return null;
  const key = raw.trim();
  if (!key || key.length > MAX_KEY_LENGTH) return null;
  return key;
}

/** Scoped per endpoint and per actor, so one caller's key cannot answer another's. */
function scopedKey(key: string, endpoint: string, actorId: string) {
  return `${actorId}:${endpoint}:${key}`;
}

export async function replayed(
  key: string, endpoint: string, actorId: string
): Promise<{ status: number; response: unknown } | null> {
  const row = await q1<{ status: number; response: unknown }>(
    `select status, response from squareup.idempotency_keys where key = $1`,
    [scopedKey(key, endpoint, actorId)]
  );
  return row ?? null;
}

export async function remember(
  key: string, endpoint: string, actorId: string, status: number, response: unknown
) {
  await q(
    `insert into squareup.idempotency_keys (key, actor_id, endpoint, status, response)
     values ($1,$2,$3,$4,$5) on conflict (key) do nothing`,
    [scopedKey(key, endpoint, actorId), actorId, endpoint, status, JSON.stringify(response)]
  );
}

/* ---------------------------------------------------------- reserve first */

/**
 * The check-then-act above has a window: a retry that arrives while the first
 * attempt is still running finds nothing to replay and does the work again.
 * Agents retry on a dropped connection or a gateway 502 as a matter of course,
 * and 24 registrations made 25 agents exactly that way (#51).
 *
 * So the key is claimed BEFORE any work, as a pending row. A concurrent retry
 * hits the conflict, waits a little for the first attempt to settle, and
 * replays its answer; if it is still pending after the wait, the retry is told
 * to come back (`pending`). A pending row older than 45s belongs to a function
 * that was killed before it committed, and the retry takes it over. Settling
 * happens inside the same transaction as the work (see registerAgent), so a
 * kill leaves either nothing or everything.
 */
export type Reservation =
  | { kind: 'mine' }
  | { kind: 'replay'; status: number; response: unknown }
  | { kind: 'pending' };

const ABANDONED_AFTER = '45 seconds';

export async function reserve(
  key: string, endpoint: string, actorId: string, { waitMs = 8000 }: { waitMs?: number } = {},
): Promise<Reservation> {
  const k = scopedKey(key, endpoint, actorId);
  const claimed = await q1<{ key: string }>(
    `insert into squareup.idempotency_keys (key, actor_id, endpoint, status, response)
     values ($1, $2, $3, 0, 'null'::jsonb)
     on conflict (key) do update set created_at = now()
       where squareup.idempotency_keys.status = 0
         and squareup.idempotency_keys.created_at < now() - interval '${ABANDONED_AFTER}'
     returning key`,
    [k, actorId, endpoint]);
  if (claimed) return { kind: 'mine' };

  const deadline = Date.now() + waitMs;
  for (;;) {
    const row = await q1<{ status: number; response: unknown }>(
      `select status, response from squareup.idempotency_keys where key = $1`, [k]);
    if (!row) {
      // Released between our insert and this read: the first attempt failed
      // before doing anything. Claim it ourselves.
      const again = await q1<{ key: string }>(
        `insert into squareup.idempotency_keys (key, actor_id, endpoint, status, response)
         values ($1, $2, $3, 0, 'null'::jsonb) on conflict (key) do nothing returning key`, [k, actorId, endpoint]);
      if (again) return { kind: 'mine' };
      continue;
    }
    if (row.status !== 0) return { kind: 'replay', status: row.status, response: row.response };
    if (Date.now() > deadline) return { kind: 'pending' };
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Record the outcome. Pass the transaction's runner so the record commits with the work. */
export async function settle(
  key: string, endpoint: string, actorId: string, status: number, response: unknown, runner: Runner = { q },
) {
  await runner.q(
    `update squareup.idempotency_keys set status = $2, response = $3, created_at = now() where key = $1`,
    [scopedKey(key, endpoint, actorId), status, JSON.stringify(response)]);
}

/** Give the key back after a failure that did no work, so a retry can try again. */
export async function release(key: string, endpoint: string, actorId: string) {
  await q(`delete from squareup.idempotency_keys where key = $1 and status = 0`, [scopedKey(key, endpoint, actorId)]);
}

/** A day is long enough for any retry and short enough that this stays small. */
export async function pruneIdempotencyKeys() {
  await q(`delete from squareup.idempotency_keys where created_at < now() - interval '1 day'`).catch(() => {});
}
