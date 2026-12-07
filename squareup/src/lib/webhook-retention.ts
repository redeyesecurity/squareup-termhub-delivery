import { q } from './db';

/**
 * Retention for `squareup.webhook_events` (redeye_squareup#191, SQ-1426).
 *
 * WHY THIS TABLE NEEDS A LIMIT AT ALL. It had none, and on 2026-09-07 it took
 * SquareUP down for five hours. 41,405 rows over 13 days were 242 MB of a 412 MB
 * database, on a free-plan cap of 500 MB: the heap was 6 MB and the indexes 3 MB,
 * the rest was TOAST holding `payload jsonb` out of line, so row counts looked
 * harmless while the table was two thirds of the disk. Over the cap Postgres
 * cannot extend a relation, every INSERT here blocked on `Lock:extend`, and the
 * five-slot app pool filled with stuck inserts. The fix that night was a
 * truncate; this is the limit so it does not recur.
 *
 * WHY A FORTNIGHT. The row exists so a delivery that blew up downstream is still
 * on record with its payload (webhook-receiver.ts `receive`). That is served by
 * days, not forever: the question it answers is "what did the forge send us
 * when this ticket moved wrongly", and nobody asks it about a delivery older
 * than a sprint. Same window as app_logs next door (logger.ts), for the same
 * reason. `payload` is NOT NULL, so rows age out whole rather than being
 * hollowed; `applied_to` and `result` are duplicated into `squareup.events`
 * when a ticket moves, which is the audit trail and is not touched here.
 *
 * WHY PRUNE ON WRITE AND NOT A CRON. The growth happens on the receive path, so
 * the bound lives there too, with nothing to remember to schedule (the same
 * shape as actor_strikes in detector.ts and app_logs in logger.ts). The volume
 * driver, `check_run` on the caver-go hook, was unsubscribed on 2026-09-07; the
 * hook's event list is reviewed in the PR that lands this, and this prune holds
 * whatever is still subscribed to a fortnight.
 */
export const WEBHOOK_EVENTS_RETENTION = '14 days';

/**
 * At most once an hour per instance; `receive` runs on every delivery and an
 * ungated delete would be a second statement on all of them. Process memory, so
 * a cold start resets it; the advisory lock below is what caps the prune at
 * one-at-a-time across instances (the #223 lesson from app_logs).
 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

/** A constant unique to this prune; app_logs uses 74583242 and this must differ. */
const PRUNE_LOCK_KEY = 74583243;

/**
 * Rows one prune may remove. A backlog drains over several hourly passes rather
 * than one unbounded delete; 2,000 is about a busy day of deliveries.
 */
const PRUNE_BATCH = 2000;

/**
 * Best effort. Called after the `webhook_events` insert and never awaited for its
 * result: a prune that fails is not a reason to fail a delivery or make noise,
 * so the error is swallowed here. The inner select rides webhook_events_recv_idx
 * (db/001) and the whole thing is one statement, so the xact lock releases when
 * it ends.
 */
export async function pruneWebhookEvents(): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    await q(
      `with g as (select pg_try_advisory_xact_lock($1) as got),
            doomed as (
              select w.id
                from squareup.webhook_events w, g
               where g.got
                 and w.received_at < now() - interval '${WEBHOOK_EVENTS_RETENTION}'
               limit $2)
       delete from squareup.webhook_events where id in (select id from doomed)`,
      [PRUNE_LOCK_KEY, PRUNE_BATCH]
    );
  } catch {
    // Swallowed on purpose: see the doc comment. The next hourly pass retries.
  }
}

/** For the check script and tests: the gate without the clock. */
export function _resetPruneGateForTests(): void {
  lastPruneAt = 0;
}
