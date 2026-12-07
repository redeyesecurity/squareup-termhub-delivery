/**
 * The shape of one application log line, and the request id that ties a set of
 * them together (SQ-484, part of SQ-483).
 *
 * Pure and import-free, for the same reason as sprint-scope.ts and
 * blocker-scope.ts: the emitter next door talks to Postgres, so a plain node
 * check script cannot load it, and the half worth checking is the half with no
 * imports. It is also why this file is safe to import from `middleware.ts`,
 * which runs on the edge runtime where `node:*` is not available.
 *
 * WHY THIS EXISTS. Before this, the whole application logged from three
 * `console` calls in the GitHub webhook receiver, all of them free prose. That
 * is not a gap in tidiness, it is the reason a failure in production can only
 * be investigated by re-running it: there is nothing to search, nothing that
 * says which requests belong together, and nothing a collector can pull. SQ-483
 * wants SquareUP's logs in Caver next to the database's, which needs them to be
 * records with fields rather than sentences.
 *
 * THE REQUEST ID IS THE POINT, not the JSON. One request fans out into an auth
 * lookup, a scope query, a write and an event insert, and when one of those is
 * the slow or broken one, the only question worth answering is "what else
 * happened in that same request". So the id is minted once at the edge
 * (`middleware.ts`), stamped on the request headers on the way in and echoed on
 * the response on the way out, which also makes it the thing a person can quote
 * from a failed API call and have somebody find the line.
 *
 * AN INBOUND ID IS UNTRUSTED INPUT. Reusing the caller's `x-request-id` is what
 * makes a trace span two services, so it is honoured, but it arrives from
 * anyone and lands in a log line and in a database column. An unvalidated one
 * is log injection: a newline forges a whole second record, and a megabyte of
 * text is a cheap way to fill a shared free-plan Postgres. Hence `isRequestId`,
 * which is deliberately narrower than "any string": shape, and a length cap.
 *
 * REDACTION IS NOT OPTIONAL HERE. The one thing a log pipeline must never do is
 * carry the credential it was logging about. `su_live_...` keys reach code as
 * header values, as `pg` error text quoting a parameter, and as prose somebody
 * pasted into a ticket, so masking happens on the way into the record rather
 * than at each call site: a call site that forgets is silent, and the record is
 * durable and shipped off-box.
 */

/* ------------------------------------------------------------------- levels */

/** Ordered, lowest first. The index IS the severity, so order is load bearing. */
export const LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export type LogLevel = (typeof LEVELS)[number];

/** What is emitted when nothing says otherwise. */
export const DEFAULT_LEVEL: LogLevel = 'info';

export function isLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value);
}

/**
 * Read a level out of configuration.
 *
 * An unrecognised value falls back rather than throwing. A logger that refuses
 * to start because `SQUAREUP_LOG_LEVEL=verbose` takes the site down over
 * telemetry, which is the wrong trade in both directions.
 */
export function levelFrom(raw: string | null | undefined, fallback: LogLevel = DEFAULT_LEVEL): LogLevel {
  const value = (raw ?? '').trim().toLowerCase();
  return isLevel(value) ? value : fallback;
}

/** True when a record at `level` should be emitted under `threshold`. */
export function levelAllowed(level: LogLevel, threshold: LogLevel): boolean {
  return LEVELS.indexOf(level) >= LEVELS.indexOf(threshold);
}

/* --------------------------------------------------------------- request id */

/** The header the id travels on, inbound and outbound. Lowercase, as `Headers` normalises. */
export const REQUEST_ID_HEADER = 'x-request-id';

/** Long enough to be an id, short enough that a log line stays a log line. */
export const REQUEST_ID_MIN = 8;
export const REQUEST_ID_MAX = 128;

/**
 * Shape of an id we are willing to repeat back.
 *
 * Alphanumerics and `.`, `_`, `:`, `-`, which covers a UUID, a Cloudflare
 * `cf-ray`, an AWS request id and an OpenTelemetry trace id. Nothing else: no
 * spaces, no control characters, no quotes, no percent escapes.
 */
const REQUEST_ID_SHAPE = /^[A-Za-z0-9._:-]+$/;

export function isRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= REQUEST_ID_MIN &&
    value.length <= REQUEST_ID_MAX &&
    REQUEST_ID_SHAPE.test(value)
  );
}

/** A fresh id. `randomUUID` is a global in Node 19+ and on the edge runtime. */
export function newRequestId(): string {
  return crypto.randomUUID();
}

/**
 * The id for this request: the caller's if it is one we can repeat, ours if not.
 *
 * A bad inbound id is REPLACED, never refused. Rejecting the request would turn
 * a header nobody meant to send into an outage, and dropping the id entirely
 * would leave exactly the requests somebody is tampering with as the ones with
 * no trace.
 */
export function requestIdFrom(inbound: string | null | undefined): string {
  return isRequestId(inbound) ? inbound : newRequestId();
}

/* -------------------------------------------------------------- redaction */

export const REDACTED = '[redacted]';

/**
 * Field names whose VALUE is a secret whatever it looks like.
 *
 * Deliberately not the bare word `key`: issue keys, project keys, room keys and
 * status keys are all called `key` in this codebase, and redacting `SQ-484`
 * would quietly gut the logs to protect nothing.
 */
const SECRET_KEY_NAME =
  /(authorization|^cookie$|set-cookie|passwd|password|secret|token|api[_-]?key|x-squareup-key|session|signature)/i;

/**
 * Secrets that can appear anywhere in free text, not just as a named field.
 *
 * `su_live_...` is the one that matters: it is a live credential, and it turns
 * up inside error strings and inside prose. The scrypt hash pattern is here
 * because a stored password hash quoted in a `pg` error is not something to
 * ship off-box either.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /su_live_[A-Za-z0-9_-]+/g,
  /scrypt\$[^\s"']+/g,
  /\bbearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
];

/** Mask credentials inside a string, leaving the rest of it readable. */
export function maskSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

/* ------------------------------------------------------------- size limits */

/** A message is a sentence, not a payload. */
export const MAX_MESSAGE = 2_000;
/** Any other string in a record. */
export const MAX_STRING = 512;
/** Keys kept per object, at any depth. */
export const MAX_FIELDS = 32;
/** How far down `fields` is walked before the rest is summarised. */
export const MAX_DEPTH = 3;

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

/**
 * A string that is safe to put in a record and in a `text` column.
 *
 * NUL is stripped rather than escaped. JSON carries it happily as an escape and
 * Postgres stores it nowhere: `jsonb` refuses the value with "unsupported
 * Unicode escape sequence" and a `text` insert carrying it fails as well. One
 * crafted byte in a header would otherwise mean the log row for that request is
 * the one that never lands. Everything else, newlines included, is left alone:
 * the record is emitted with `JSON.stringify`, which escapes them, so a value
 * cannot forge a second line.
 */
export function sanitizeText(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return truncate(maskSecrets(text.replace(/\u0000/g, '')), max);
}

/* ----------------------------------------------------------------- records */

/** Anything a call site may attach to a record. */
export type LogFields = Record<string, unknown>;

/**
 * One log line.
 *
 * The flat, named fields are the ones every record has and every consumer
 * filters on, so they are columns in `squareup.app_logs` rather than keys in
 * `fields`. Anything else goes in `fields`, which is `jsonb`.
 */
export interface LogRecord {
  ts: string;
  level: LogLevel;
  /** Dotted name of what happened: `request.finished`, `webhook.refused`. */
  event: string;
  msg?: string;
  request_id?: string;
  method?: string;
  path?: string;
  status?: number;
  duration_ms?: number;
  /** Handle of the actor the request authenticated as, when it did. */
  actor?: string;
  actor_kind?: string;
  fields?: LogFields;
}

export interface LogInput {
  level: LogLevel;
  event: string;
  msg?: string;
  requestId?: string;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  actor?: string;
  actorKind?: string;
  fields?: LogFields;
  /** Injectable so a check script can assert the record without mocking time. */
  now?: Date;
}

/** Recursively mask, truncate and cap one value. */
function clean(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'string':
      return sanitizeText(value, MAX_STRING);
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
      return value;
    case 'bigint':
      return String(value);
    case 'function':
    case 'symbol':
      return `[${typeof value}]`;
    default:
      break;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeText(value.message, MAX_STRING),
      stack: value.stack ? sanitizeText(value.stack, MAX_MESSAGE) : undefined,
    };
  }
  if (depth >= MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) {
    return value.slice(0, MAX_FIELDS).map((v) => clean(v, depth + 1));
  }
  const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_FIELDS);
  const out: LogFields = {};
  for (const [k, v] of entries) {
    out[k] = SECRET_KEY_NAME.test(k) ? REDACTED : clean(v, depth + 1);
  }
  return out;
}

/**
 * Normalise a call site's arguments into the record that is written and stored.
 *
 * Keys are assembled in a fixed order and undefined ones are dropped, so two
 * records of the same kind serialise identically and a reader diffing two lines
 * sees the difference rather than the key order.
 */
export function buildRecord(input: LogInput): LogRecord {
  const fields = input.fields ? (clean(input.fields, 0) as LogFields) : undefined;
  const record: LogRecord = {
    ts: (input.now ?? new Date()).toISOString(),
    level: input.level,
    event: sanitizeText(input.event, MAX_STRING),
  };
  if (input.msg !== undefined) record.msg = sanitizeText(input.msg, MAX_MESSAGE);
  if (isRequestId(input.requestId)) record.request_id = input.requestId;
  if (input.method) record.method = sanitizeText(input.method, 16);
  if (input.path) record.path = sanitizeText(input.path, MAX_STRING);
  if (typeof input.status === 'number' && Number.isFinite(input.status)) record.status = Math.trunc(input.status);
  if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)) {
    record.duration_ms = Math.max(0, Math.round(input.durationMs));
  }
  if (input.actor) record.actor = sanitizeText(input.actor, MAX_STRING);
  if (input.actorKind) record.actor_kind = sanitizeText(input.actorKind, 16);
  if (fields && Object.keys(fields).length) record.fields = fields;
  return record;
}

/**
 * The line that reaches stdout. One record, one line, always parseable.
 *
 * Netlify's log drain splits on newlines, so a record that spans two lines is
 * two broken records rather than one readable one. `JSON.stringify` escapes
 * every newline inside a value, which is what makes that structural instead of
 * a rule call sites have to remember.
 */
export function formatRecord(record: LogRecord): string {
  return JSON.stringify(record);
}
