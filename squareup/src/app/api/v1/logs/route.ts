import { fail, guard, invalidField, isResponse, json, Where } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { cursorFor, parseLogQuery } from '@/lib/logs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The application log tap (SQ-485, part of SQ-483).
 *
 * `GET /api/v1/events` is the same shape over `squareup.events`, the audit
 * trail. This one is over `squareup.app_logs`, the request log SQ-484 writes:
 * one row per record, `id` as the cursor, and a shipper polling `?since=` and
 * writing each batch into Caver as `squareup:app`. Until this route existed
 * those rows were only reachable by connecting to the database, which the
 * collector cannot do and should not be able to.
 *
 * WHERE A POLL STOPS IS THE INTERESTING PART, and `src/lib/logs.ts` is where it
 * is explained: ids are handed out before commit, so reading to `max(id)` can
 * step over a row that was still in flight, and the cursor is then past it
 * forever. This stops at a horizon instead, computed from `wrote_at` (db/023).
 *
 * NOT SCOPED, REFUSED INSTEAD. The events tap filters by project because events
 * have one. A log record does not: it is one line about one HTTP request, and
 * the set of paths the fleet called is not divisible into projects. So a guest
 * gets a refusal rather than a filtered view, which is the honest answer. An
 * empty array would say "there is nothing here for you" about a surface that
 * simply has no per-project half to return.
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  if (ctx.scope.isScoped) {
    return fail(403, 'forbidden',
      'The application log is one stream of every request the system served, and it does not divide by project. Only a full-reach actor may read it.');
  }

  const parsed = parseLogQuery(new URL(req.url).searchParams);
  if (!parsed.ok) return invalidField(parsed.field, parsed.expected);
  const { since, limit, settleMs, levels, event, requestId } = parsed.query;

  // The horizon, in its own statement rather than as a subquery, because it is
  // the decision this route exists to make and it is worth being able to read.
  // It walks the primary key backwards from the newest row and stops at the
  // first one written longer ago than the window, so it touches only the rows
  // inside the window, never the table. `settle_ms=0` makes the cutoff `now`,
  // and the horizon is then simply the newest row.
  const edge = await q1<{ horizon: string | null }>(
    `select (select id from squareup.app_logs
              where wrote_at <= clock_timestamp() - ($1::int * interval '1 millisecond')
              order by id desc limit 1) as horizon`,
    [settleMs]);
  const horizon = Number(edge?.horizon ?? 0);

  // Nothing has settled past the caller's cursor. Said with the same shape as a
  // full answer: a poller should not have to branch on an empty batch, and the
  // cursor it gets back is still the one to send next time.
  if (horizon <= since) {
    return json({ logs: [], cursor: since, count: 0, horizon, settle_ms: settleMs });
  }

  const where = new Where();
  where.add('id > ?', since);
  // The horizon is a bound on the ID, not a predicate on each row. That is the
  // difference between "stop here" and "skip anything recent": a per-row filter
  // would drop a row whose `wrote_at` fell inside the window while returning a
  // later one, and the cursor would then advance past the row that was dropped,
  // which is the exact loss the horizon exists to prevent.
  where.add('id <= ?', horizon);
  if (levels) where.add('level = any(?::text[])', levels);
  if (event) where.add('event = ?', event);
  if (requestId) where.add('request_id = ?', requestId);

  const logs = await q<{ id: string }>(
    `select id, ts, wrote_at, level, event, message, request_id,
            method, path, status, duration_ms, actor_handle, fields
       from squareup.app_logs
      ${where.clause()}
      order by id limit $${where.next}`,
    [...where.params, limit]);

  const lastId = logs.length ? Number(logs[logs.length - 1].id) : null;
  return json({
    logs,
    // Not always the last row's id: see `cursorFor`. A filtered poll that
    // matched nothing has still read up to the horizon, and saying so is what
    // stops it re-scanning the same range on every poll from now on.
    cursor: cursorFor({ since, horizon, lastId, count: logs.length, limit }),
    count: logs.length,
    horizon,
    settle_ms: settleMs,
  });
}
