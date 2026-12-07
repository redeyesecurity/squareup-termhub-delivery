/**
 * Where a SquareUP log record lands in Caver, and how long it stays (SQ-487).
 *
 * Pure on purpose. Everything decided here fails silently in production. A
 * shipper that writes an index name nobody declared does not error: Caver
 * auto-creates the index on first ingest, or, with auto-create off, routes the
 * batch to the catch-all `index=unknown`. Either way records keep landing, the
 * HELD response is still 200, and the retention policy applies to an index the
 * data is not in. A window shorter than Caver's floor is quieter still: it is
 * clamped up and enforced at the floor, so the declared number and the real one
 * differ with nothing to read.
 *
 * So none of it waits for a gateway. scripts/caver-collection-check.mjs asserts
 * it with no network, no token and no lake.
 */
import { caver, indexes, streams } from '../../infra/caver-config.mjs';

/**
 * The routing for one stream: which index, which sourcetype, which source.
 *
 * Throws on a name that is not declared rather than defaulting. A misspelled
 * stream that fell back to the audit index would be the misroute above, with a
 * plausible-looking index name on it.
 *
 * @param {string} stream one of the keys of `streams`
 * @returns {{stream:string,index:string,sourcetype:string,source:string}}
 */
export function routeFor(stream) {
  const s = streams[stream];
  if (!s) {
    throw new Error(`no such SquareUP log stream: ${stream}. Declared: ${Object.keys(streams).join(', ')}`);
  }
  return { stream, index: s.index, sourcetype: s.sourcetype, source: caver.source };
}

/** Every declared index name, sorted, so callers cannot depend on object order. */
export function indexNames() {
  return Object.keys(indexes).sort();
}

/** Every declared stream name, sorted. */
export function streamNames() {
  return Object.keys(streams).sort();
}

/**
 * What runs a stream's shipper, and what it runs.
 *
 * `launchd` is the job label, or null, and when it is null `unscheduled` says
 * why and where that is tracked. Exactly one of the two is set, and a stream
 * with neither throws rather than reporting an unknown as scheduled: an
 * absence reading as "fine" is the whole of #205, where this file claimed
 * three live streams and two of them had never been invoked.
 *
 * @param {string} stream one of the keys of `streams`
 * @returns {{stream:string,script:string,launchd:string|null,unscheduled:string|null}}
 */
export function scheduleFor(stream) {
  const s = streams[stream];
  if (!s) {
    throw new Error(`no such SquareUP log stream: ${stream}. Declared: ${Object.keys(streams).join(', ')}`);
  }
  const launchd = s.schedule ?? null;
  const unscheduled = s.unscheduled ?? null;
  if (Boolean(launchd) === Boolean(unscheduled)) {
    throw new Error(
      `stream ${stream} must declare exactly one of schedule or unscheduled, not ${launchd && unscheduled ? 'both' : 'neither'}`
    );
  }
  return { stream, script: s.script, launchd, unscheduled };
}

/**
 * The window Caver will ACTUALLY enforce for an index, which is not always the
 * declared one: a positive window is clamped up to the floor
 * (`RetentionConfig.DaysForIndex`, internal/lake/retention.go), and a window of
 * zero or less means unlimited, never delete.
 *
 * @param {string} index
 * @returns {number} days, or 0 for unlimited
 */
export function effectiveRetentionDays(index) {
  const declared = indexes[index]?.retentionDays;
  if (declared === undefined) throw new Error(`no such SquareUP index: ${index}`);
  if (declared <= 0) return 0;
  return Math.max(declared, caver.retentionMinDays);
}

/**
 * The `CAVER_LAKE_RETENTION_OVERRIDES` value: the older per-index day map.
 * Only SquareUP's indexes appear in it, because an operator merges this into
 * whatever the collector already carries for the other sources.
 */
export function retentionOverrides() {
  return Object.fromEntries(indexNames().map((n) => [n, indexes[n].retentionDays]));
}

/**
 * The `CAVER_LAKE_OVERRIDES` value: the indexes.conf policy layer, which takes
 * precedence over the day map above. Only `retentionDays` is set, so every
 * other dimension keeps whatever preset the collector resolves; this ticket is
 * about retention, not about tuning how SquareUP's data rolls.
 */
export function lakeOverrides() {
  return Object.fromEntries(indexNames().map((n) => [n, { retentionDays: indexes[n].retentionDays }]));
}

/**
 * One SquareUP event to one HELD record. Flat, searchable, no nesting surprises.
 *
 * It lives here rather than in the shipper so the check can assert the record
 * that actually goes over the wire carries the declared routing, not a copy of
 * it that agrees today. The shipper is a poller and a retry loop; this is the
 * shape.
 *
 * @param {object} e a row from GET /api/v1/events
 * @param {string} host the SquareUP hostname the event came from
 */
export function eventRecord(e, host) {
  const route = routeFor('event');
  return {
    time: Math.floor(new Date(e.created_at).getTime() / 1000),
    index: route.index,
    sourcetype: route.sourcetype,
    source: route.source,
    host,
    event: {
      event_id: Number(e.id),
      action: e.kind,                       // issue.transitioned, issue.claimed, ...
      category: String(e.kind).split('.')[0],
      actor: e.actor_handle ?? 'system',
      actor_kind: e.actor_kind ?? 'system',
      project: e.project_key ?? null,
      issue: e.issue_key ?? null,
      issue_type: e.issue_type ?? null,
      field: e.field ?? null,
      from: e.from_value ?? null,
      to: e.to_value ?? null,
      ...(e.payload && Object.keys(e.payload).length ? { detail: e.payload } : {}),
      at: e.created_at,
    },
  };
}

/**
 * One row from `GET /api/v1/logs` to one HELD record (SQ-485).
 *
 * THE PAYLOAD KEY IS `event`, AND IT IS NOT OURS TO CHOOSE (#205). This used to
 * nest under `log`, on the reasoning that `squareup:app` and `squareup:postgres`
 * share an index and should share field names, which is good reasoning about the
 * wrong half of the record. The outer object is HELD's envelope, not ours:
 * `DecodeHEC` in caver-go `internal/ingest/event.go` reads `time`, `host`,
 * `source`, `sourcetype`, `index` and `event`, and refuses a body whose `event`
 * is absent with `400 held envelope missing 'event'`. A `log` key is not a
 * different arrangement of the payload, it is no payload at all.
 *
 * Nothing caught it for a year because the shipper was never scheduled (#205),
 * so no batch was ever offered to a collector, and the check that asserts this
 * record's shape asserted it against the declaration it came from rather than
 * against the receiver. The shared field names the old comment wanted are still
 * shared: they are the keys INSIDE the envelope, which is where they were
 * always doing the work.
 *
 * NOTHING IS REDACTED HERE, and that is not an omission. The app log is masked
 * on the way INTO the record by `src/lib/log.ts` (SQ-484), before it is printed
 * and before the row is written, which is the only place masking can do any
 * good: a credential that reached `squareup.app_logs` is already stored, and
 * hiding it on the way out would hide it from the lake and from nobody else.
 * `postgresRecord` redacts because its source is Postgres, which logs query
 * text in the clear and has never heard of any of this.
 *
 * @param {object} row a row from GET /api/v1/logs
 * @param {string} host the SquareUP hostname the record came from
 */
export function appRecord(row, host) {
  const route = routeFor('app');
  const fields = row.fields && Object.keys(row.fields).length ? row.fields : null;
  return {
    // When the thing happened, not when the row was written. Those differ here
    // by design: the row is inserted after the response has been sent.
    time: Math.floor(Date.parse(row.ts) / 1000),
    index: route.index,
    sourcetype: route.sourcetype,
    source: route.source,
    host,
    event: {
      log_id: Number(row.id),
      level: row.level,
      // `request.finished`, `auth.failed`, `webhook.refused`. `category` is the
      // half before the dot, so a search can ask for everything about requests
      // without listing the events one at a time, the same way eventRecord
      // splits `issue.claimed`.
      //
      // `action`, not `event`, for the same reason eventRecord calls it that:
      // the envelope key is already `event`, so a payload field of that name
      // reads as `event.event` at the only place anybody looks at it.
      action: row.event,
      category: String(row.event ?? '').split('.')[0],
      message: row.message ?? null,
      // The reason the whole stream is worth having: every record raised while
      // handling one request carries the same value, so a line found in the
      // lake leads to the rest of what happened around it.
      request_id: row.request_id ?? null,
      method: row.method ?? null,
      path: row.path ?? null,
      status: row.status ?? null,
      duration_ms: row.duration_ms ?? null,
      actor: row.actor_handle ?? 'system',
      at: row.ts,
      // How long the row waited behind the response it was logging (db/023).
      // Shipped because a widening gap is the first sign the log is queueing,
      // and it is invisible from anywhere else.
      written_at: row.wrote_at ?? null,
      ...(fields ? { detail: fields } : {}),
    },
  };
}

/**
 * Postgres's own severities, mapped onto the same four levels `app_logs` will
 * use (SQ-484: debug, info, warn, error), so a search across `squareup_ops`
 * does not need to know which sourcetype it is reading. `debug1`..`debug5`
 * collapse to one level; a default `log_min_messages` never emits them anyway.
 */
const PG_LEVELS = {
  debug5: 'debug', debug4: 'debug', debug3: 'debug', debug2: 'debug', debug1: 'debug',
  log: 'info', info: 'info', notice: 'info',
  warning: 'warn',
  error: 'error', fatal: 'error', panic: 'error',
};

/**
 * @param {string|null|undefined} severity Postgres's `error_severity`, any case
 * @returns {'debug'|'info'|'warn'|'error'} `info` for anything unrecognised: a
 *   severity nobody can name should not vanish from `squareup_ops`, it should
 *   sort with the routine records rather than disappear from a level filter.
 */
export function levelFromSeverity(severity) {
  return PG_LEVELS[String(severity ?? '').toLowerCase()] ?? 'info';
}

/**
 * Postgres logs the query in the clear, and a slow or failing query is exactly
 * the kind that gets logged: a connection string quoted whole in a FATAL line,
 * an `su_live_` key pasted into a one-off diagnostic query, a bearer value in
 * a comment somebody left on a statement while debugging. Redaction runs on
 * the way into the record because a record already shipped off-box cannot be
 * recalled. This is deliberately smaller than `src/lib/log.ts` (SQ-484): two
 * shapes worth catching here, not a general-purpose scrubber.
 */
const SECRET_PATTERNS = [
  [/su_live_[A-Za-z0-9_-]+/g, '[redacted]'],
  [/Bearer\s+\S+/gi, 'Bearer [redacted]'],
  // user:password@ in a connection URI, e.g. the pooler URLs this app itself uses.
  [/:\/\/([^:/@\s]+):([^@/\s]+)@/g, '://$1:[redacted]@'],
];

function redact(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * One row from Supabase's `postgres_logs` (the Management API's `logs.all`
 * analytics endpoint) to one HELD record.
 *
 * The endpoint returns `timestamp` as microseconds since the epoch, not
 * milliseconds. Dividing by 1000 once instead of twice is the mistake this
 * exists to prevent silently making: a "just happened" record would still
 * carry a plausible-looking `time`, not a `NaN` that would fail loudly.
 *
 * @param {object} row a row from the `logs.all` analytics endpoint, already
 *   flattened out of `metadata[].parsed[]` by the query that fetched it
 * @param {string} host the SquareUP hostname the database backs
 */
export function postgresRecord(row, host) {
  const route = routeFor('postgres');
  const micros = Number(row.timestamp);
  return {
    time: Math.floor(micros / 1_000_000),
    index: route.index,
    sourcetype: route.sourcetype,
    source: route.source,
    host,
    // `event`, because it is HELD's envelope key and not a name this repo picks.
    // See appRecord above: a record nested under `log` is refused outright with
    // `400 held envelope missing 'event'`, so this stream was unshippable for
    // the same reason and had the same year of silence behind it (#205).
    event: {
      log_id: row.id ?? null,
      level: levelFromSeverity(row.error_severity),
      severity: row.error_severity ?? null,
      message: redact(row.event_message ?? ''),
      database: row.database_name ?? null,
      user: row.user_name ?? null,
      application: row.application_name ?? null,
      sql_state: row.sql_state_code ?? null,
      ...(row.query ? { query: redact(row.query) } : {}),
      ...(row.detail ? { detail: redact(row.detail) } : {}),
      ...(row.hint ? { hint: redact(row.hint) } : {}),
      at: new Date(micros / 1000).toISOString(),
    },
  };
}

/**
 * The policy as the two lines an operator sets on the Caver collector host.
 * Rendered rather than documented as prose so the JSON is copied, not retyped:
 * a hand-typed override map that fails to parse is discarded best-effort with a
 * log line, leaving every index on the unlimited default.
 *
 * @returns {{name:string,value:string}[]}
 */
export function policyEnvLines() {
  return [
    { name: caver.policyEnv.lakeOverrides, value: JSON.stringify(lakeOverrides()) },
    { name: caver.policyEnv.retentionOverrides, value: JSON.stringify(retentionOverrides()) },
  ];
}
