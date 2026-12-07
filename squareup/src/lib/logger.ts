import { AsyncLocalStorage } from 'node:async_hooks';
// `next/server.js`, not the extensionless `next/server`: this package ships
// no "exports" map, so Node's own ESM resolver (not tsc, not Next's bundler,
// both of which resolve either form the same way) requires the real file
// extension for a bare specifier the same way it requires one for a
// relative path. scripts/audit-anchor-run.mjs (SQ-987 slice 1) reaches this
// file through audit.ts, and Node strips rather than compiles a script's
// imports (db.ts's own comment, SQ-809).
import { after } from 'next/server.js';
// Extensions required, not style: scripts/audit-anchor-run.mjs (SQ-987
// slice 1) reaches this file through audit.ts/audit-anchor.ts, and Node
// strips rather than compiles a script's imports, so an extensionless
// specifier is a hard ERR_MODULE_NOT_FOUND at import time (db.ts's own
// comment, SQ-809).
import { q } from './db.ts';
import {
  buildRecord,
  formatRecord,
  levelAllowed,
  levelFrom,
  requestIdFrom,
  REQUEST_ID_HEADER,
  type LogFields,
  type LogLevel,
  type LogRecord,
} from './log.ts';

/**
 * The emitter: where a record actually goes (SQ-484, part of SQ-483).
 *
 * `log.ts` next door decides what a record IS and is import-free so a check
 * script can load it. This half is the side effects, and it has two sinks on
 * purpose:
 *
 *   stdout   one JSON line, which Netlify's function log already collects and
 *            which is what you read during local development.
 *   postgres one row in `squareup.app_logs`, which is the surface SQ-485's
 *            `GET /api/v1/logs` pulls by cursor for the Caver collector.
 *
 * WHY BOTH. stdout alone is unreachable: the running site is a Netlify
 * function, so a line printed there can only be read by a human in the Netlify
 * dashboard, which is the same "configured only in somebody's browser" problem
 * the rest of this repo refuses. Postgres alone would lose the records emitted
 * when Postgres is what broke. So the line is always printed and the row is
 * best effort.
 *
 * THE ROW IS BEST EFFORT, AND THAT IS A REAL LIMIT. It is written from `after`,
 * which runs once the response has been sent and keeps the instance alive to
 * do it, so logging never adds latency to a request and a failing insert can
 * never fail a request that otherwise worked. What it costs is certainty: a
 * frozen or killed instance drops the row, so `app_logs` is a good log and not
 * an audit trail. The audit trail is `squareup.events`, which is written inside
 * the same transaction as the mutation it records, and that difference is
 * deliberate rather than an oversight to fix later.
 */

/* --------------------------------------------------------- configuration */

function threshold(): LogLevel {
  return levelFrom(process.env.SQUAREUP_LOG_LEVEL);
}

type Sink = 'both' | 'stdout' | 'none';

function sink(): Sink {
  const raw = (process.env.SQUAREUP_LOG_SINK ?? '').trim().toLowerCase();
  return raw === 'stdout' || raw === 'none' ? raw : 'both';
}

/* ------------------------------------------------------- request context */

/** What every record emitted during one request inherits. */
export interface RequestLog {
  requestId: string;
  method: string;
  path: string;
  /** `performance.now()` at the start, so duration is monotonic. */
  startedAt: number;
  actorId?: string;
  actorHandle?: string;
  actorKind?: string;
  /** Set once `finishRequest` has emitted, so one request is one access line. */
  finished: boolean;
}

const requests = new AsyncLocalStorage<RequestLog>();

export interface BeginRequestOptions {
  /**
   * Log this instead of the real path.
   *
   * For the one route whose path CONTAINS the credential: a share link is
   * `/api/share/{token}/messages` and the token is the whole of the
   * authorisation. Logging it verbatim would put a working credential in the
   * log surface and then ship it to a collector, which is the one thing this
   * module exists not to do. Everywhere else the real path is right.
   */
  logPath?: string;
}

/**
 * Start the request context. Idempotent: the second caller gets the first one.
 *
 * `enterWith` rather than `run(store, fn)` because there is nothing to wrap. A
 * Next route handler is called by the framework, so the app never holds the
 * function whose execution a `run` would have to enclose. `enterWith` sets the
 * store for the remainder of this execution and everything it awaits, which is
 * exactly the life of one request. Idempotence matters because `guard` calls
 * this on behalf of every /api/v1 route, and the handful of routes that do not
 * guard call it themselves.
 */
export function beginRequest(req: Request, opts: BeginRequestOptions = {}): RequestLog {
  const existing = requests.getStore();
  if (existing) return existing;
  const url = new URL(req.url);
  const ctx: RequestLog = {
    // Minted at the edge by `middleware.ts` and stamped on the request headers,
    // so the id in the log is the same one the caller got back in its response.
    // Falling back to a fresh one keeps a request that somehow skipped
    // middleware traceable rather than anonymous.
    requestId: requestIdFrom(req.headers.get(REQUEST_ID_HEADER)),
    method: req.method,
    // Path only, never the query string. `GET /chat/rooms/{room}/stream` takes
    // `?key=su_live_...` because EventSource cannot set a header, so a logged
    // URL would be a logged credential on a perfectly ordinary request.
    path: opts.logPath ?? url.pathname,
    startedAt: performance.now(),
    finished: false,
  };
  requests.enterWith(ctx);
  return ctx;
}

export function currentRequest(): RequestLog | undefined {
  return requests.getStore();
}

/** The id to quote back to a caller, when there is one. */
export function currentRequestId(): string | undefined {
  return requests.getStore()?.requestId;
}

/**
 * Attach the authenticated actor to the request context.
 *
 * Called from `guard` once authentication has resolved, so every record emitted
 * after that point says who was asking without the call site passing it. The
 * handle rather than the id is what a person searches by; the id is stored too,
 * so a query can join.
 */
export function noteActor(actor: { id: string; handle: string; kind: string }): void {
  const ctx = requests.getStore();
  if (!ctx) return;
  ctx.actorId = actor.id;
  ctx.actorHandle = actor.handle;
  ctx.actorKind = actor.kind;
}

/* ---------------------------------------------------------------- emit */

/**
 * Persistence gives up after this many consecutive failures.
 *
 * Without it, a missing table or a database that is down turns every request
 * into a second failing round trip, and the logger becomes the load. It is
 * per instance and never re-armed: a new function instance tries again, which
 * is the granularity a deploy or a database coming back already has.
 */
const PERSIST_FAILURE_LIMIT = 3;
let persistFailures = 0;

/**
 * How long a row stays in `app_logs`.
 *
 * WHY THIS TABLE NEEDS A LIMIT AT ALL. Nothing deleted from here, ever. The
 * table was 289,176 rows and 107 MB on 2026-09-11, which was 39% of the whole
 * database, growing at about 22,000 rows and 4 MB a day. That is roughly 1.4 GB
 * a year against a 500 MB cap, and the cost is not only the space: every full
 * read of the table pays for its size, so an unpruned log makes every scan of
 * it more expensive than the last (SQ #203).
 *
 * WHY A FORTNIGHT AND NOT A DAY. `idempotency_keys` and `login_attempts` next
 * door get one day, because a throttle window has no value once it has passed.
 * This one is a log somebody reads to find out what happened, so the window is
 * the question "how far back would we want to look". A fortnight covers a
 * sprint.
 *
 * WHY NOT SHORTER, WHICH WOULD SAVE MORE, AND WHY IT IS STILL A FORTNIGHT.
 * `scripts/caver-app-shipper.mjs` copies these rows into Caver, which makes
 * this table a staging buffer and a much shorter window obviously safe. When
 * this constant was first written the shipper was not deployed at all: no state
 * file, nothing scheduling it, cursor still 0, so Postgres held the only copy
 * and a fortnight was chosen to bound the growth without being the thing that
 * destroyed that copy (#205).
 *
 * It is scheduled now, on launchd every five minutes
 * (`tools/launchd/ai.etairos.squareup-caver-app-shipper.plist`), and this
 * number has deliberately not moved with it. One backfill is not a track
 * record, and the direction of the mistake is not symmetric: too long costs
 * money, too short destroys rows whose second copy nobody has watched arrive
 * yet. What shortening it waits on is the cursor advancing across several days
 * without the stall alarm firing, and a Caver search over
 * `index=squareup_ops sourcetype=squareup:app` returning rows for a window this
 * window would already have deleted. That is #351, with the reasoning to be
 * rewritten here when it lands.
 *
 * It deletes nothing on the day it ships, because the oldest row is younger
 * than the window. That is deliberate: this caps the table rather than
 * truncating it, and the first real delete happens once a row is genuinely two
 * weeks old.
 */
const LOG_RETENTION = "14 days";

/**
 * At most once an hour per instance. `persist` runs on every logged request, so
 * an ungated delete would be a second statement on all of them.
 *
 * This gate is necessary but NOT sufficient, and issue #223 is why. `lastPruneAt`
 * lives in process memory, and on serverless every cold start resets it to 0, so
 * under load many instances pass this gate at once and stack concurrent deletes.
 * The cross-instance guard below (a session advisory lock) is what actually caps
 * the prune at one-at-a-time across the whole fleet; this stays only as the cheap
 * first gate that spares most requests a round trip.
 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

/**
 * A fixed key for `pg_try_advisory_xact_lock`. Any constant unique to this prune
 * works; it only has to be the same across every instance so they contend on it.
 */
const PRUNE_LOCK_KEY = 74583242;

/**
 * How many rows one prune may remove. Bounds a single run so a long backlog is
 * drained over several hourly passes instead of one unbounded delete.
 */
const PRUNE_BATCH = 5000;

/**
 * Best effort, and deliberately not awaited for its result: this runs after the
 * response has been sent, and a failure to prune is not a reason to make any
 * noise. The same `.catch(() => {})` the two prunes next door use.
 *
 * The cut is on `wrote_at`, not `ts`. `ts` is stamped by the emitter when the
 * thing happened and does not agree with insertion order, so a cut on it holds
 * back the wrong rows (see `db/023_app_logs_wrote_at.sql`). `wrote_at` is
 * written by Postgres microseconds from the `nextval` that assigns the id, so
 * it runs in the same order as the primary key: everything this deletes is
 * strictly below everything it keeps, which is the property a cursor reader
 * over `id` needs in order not to lose rows it has not reached yet.
 */
async function pruneAppLogs(): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    // One statement, so it is one implicit transaction and the xact lock releases
    // at its end. `g` takes the advisory lock once; if another instance holds it,
    // `got` is false, `doomed` is empty, and the delete removes nothing rather
    // than piling a second full run onto a busy database (#223). The inner select
    // rides app_logs_wrote_at_idx (db/029) and is capped at PRUNE_BATCH so no
    // single prune is unbounded.
    await q(
      `with g as (select pg_try_advisory_xact_lock($1) as got),
            doomed as (
              select l.id
                from squareup.app_logs l, g
               where g.got
                 and l.wrote_at < now() - interval '${LOG_RETENTION}'
               limit $2)
       delete from squareup.app_logs where id in (select id from doomed)`,
      [PRUNE_LOCK_KEY, PRUNE_BATCH]
    );
  } catch {
    // Swallowed here rather than at the call site, and the difference matters.
    // `persist` counts its own failures and stops writing rows after three, so
    // a prune that threw where `persist` could see it would be indistinguishable
    // from the insert failing and would eventually turn logging off. A prune
    // that cannot run is not a logging failure.
  }
}

async function persist(record: LogRecord, actorId?: string): Promise<void> {
  if (persistFailures >= PERSIST_FAILURE_LIMIT) return;
  try {
    await q(
      `insert into squareup.app_logs
         (ts, level, event, message, request_id, method, path, status, duration_ms,
          actor_id, actor_handle, fields)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
      [
        record.ts,
        record.level,
        record.event,
        record.msg ?? null,
        record.request_id ?? null,
        record.method ?? null,
        record.path ?? null,
        record.status ?? null,
        record.duration_ms ?? null,
        actorId ?? null,
        record.actor ?? null,
        JSON.stringify(record.fields ?? {}),
      ]
    );
    persistFailures = 0;
    // Only after a write we know worked, so the prune never adds a second
    // round trip to a database that is already failing.
    await pruneAppLogs();
  } catch (err) {
    persistFailures++;
    if (persistFailures === PERSIST_FAILURE_LIMIT) {
      // Straight to stderr, not back through log(): a logger that logs its own
      // failure through itself either recurses or is silent, and both are worse
      // than one honest line saying the rows stopped.
      console.error(
        formatRecord(
          buildRecord({
            level: 'error',
            event: 'log.persist_disabled',
            msg: `app_logs inserts failed ${PERSIST_FAILURE_LIMIT} times in a row, this instance has stopped trying`,
            fields: { error: err instanceof Error ? err.message : String(err) },
          })
        )
      );
    }
  }
}

/**
 * Run work once the response has been sent.
 *
 * `after` throws when there is no request to be after (a script, a module
 * evaluated at build time), so the fallback is a detached promise. That one can
 * be dropped by a frozen instance, which is the same trade the log row already
 * makes and better than a logger that throws at its call site.
 *
 * Exported because the misbehaviour detectors (SQ-350) want exactly this trade
 * and for exactly this reason: never add latency to a request, never fail one,
 * and accept that a frozen instance drops the work. Written once here rather
 * than twice, so there is one answer to "what happens when `after` is not
 * available" instead of two that can drift.
 */
export function afterResponse(work: () => Promise<unknown>): void {
  const run = () => work().then(() => undefined).catch(() => {});
  try {
    after(run);
  } catch {
    void run();
  }
}

/** Queue the log row for after the response. */
function schedulePersist(record: LogRecord, actorId?: string): void {
  if (sink() !== 'both') return;
  afterResponse(() => persist(record, actorId));
}

/** Emit one record: the line always, the row when there is a sink for it. */
export function emit(record: LogRecord, actorId?: string): void {
  if (sink() === 'none') return;
  const line = formatRecord(record);
  if (record.level === 'error') console.error(line);
  else if (record.level === 'warn') console.warn(line);
  else console.log(line);
  schedulePersist(record, actorId);
}

/**
 * Log something, with whatever the current request already knows attached.
 *
 * `event` is a dotted name and is the field to search on: `request.finished`,
 * `webhook.refused`, `webhook.secret_missing`. `msg` is for the human reading
 * one line; anything a query might filter or group by belongs in `fields`.
 */
export function log(level: LogLevel, event: string, msg?: string, fields?: LogFields): void {
  if (!levelAllowed(level, threshold())) return;
  const ctx = requests.getStore();
  emit(
    buildRecord({
      level,
      event,
      msg,
      fields,
      requestId: ctx?.requestId,
      method: ctx?.method,
      path: ctx?.path,
      actor: ctx?.actorHandle,
      actorKind: ctx?.actorKind,
    }),
    ctx?.actorId
  );
}

export const logger = {
  debug: (event: string, msg?: string, fields?: LogFields) => log('debug', event, msg, fields),
  info: (event: string, msg?: string, fields?: LogFields) => log('info', event, msg, fields),
  warn: (event: string, msg?: string, fields?: LogFields) => log('warn', event, msg, fields),
  error: (event: string, msg?: string, fields?: LogFields) => log('error', event, msg, fields),
};

/**
 * The access line: one record per request, carrying the status and how long it
 * took.
 *
 * Called from `json` and `fail` in api.ts, which is where every /api/v1
 * response is built. That is the only choke point the App Router offers on the
 * way OUT: middleware runs before the handler and cannot see what it returned,
 * and wrapping forty route files by hand is a change whose next new route
 * silently opts out.
 *
 * The level is derived from the status rather than passed, so a 500 is an
 * `error` record and shows up in a level filter without any call site
 * remembering to say so. `finished` guards against a route that builds more
 * than one response: the first one it built is the one it returns.
 */
export function finishRequest(status: number, fields?: LogFields): void {
  const ctx = requests.getStore();
  if (!ctx || ctx.finished) return;
  ctx.finished = true;
  const level: LogLevel = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
  if (!levelAllowed(level, threshold())) return;
  emit(
    buildRecord({
      level,
      event: 'request.finished',
      requestId: ctx.requestId,
      method: ctx.method,
      path: ctx.path,
      status,
      durationMs: performance.now() - ctx.startedAt,
      actor: ctx.actorHandle,
      actorKind: ctx.actorKind,
      fields,
    }),
    ctx.actorId
  );
}
