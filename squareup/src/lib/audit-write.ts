import { createHash } from 'node:crypto';
// Extensions required, not style: scripts import this file directly and Node
// strips rather than compiles a script's imports (db.ts's own comment,
// SQ-809; scripts/strip-mode-check.mjs guards it in CI).
import { AUDIT_WRITE_FAILED_ACTION, canonicalJson, computeAuditHash, normalizeAuditDetail } from './audit-chain.ts';
import { HttpError } from './http-error.ts';

/**
 * Writing an audit row, and what happens when that fails (redeye_squareup#466).
 *
 * Until 0.106.2 a failed `recordAudit` inserted nothing and logged one
 * prunable `app_logs` line. `seq` comes from the last row that exists, so the
 * next successful write took the same seq the lost row would have had: no
 * gap, no broken hash, and `audit-verify` reported an intact chain over a row
 * that never landed. The docs said the opposite.
 *
 * Now a failed write leaves its trace IN THE CHAIN:
 *
 *   1. The row cannot be written (the database refused it, or
 *      `normalizeAuditDetail` refused a value with no single JSON form).
 *   2. A minimal `audit.write_failed` row is appended to the same tenant's
 *      chain instead, under the same actor, request id and address, carrying
 *      ONLY values this module builds itself (`writeFailedInput`): the failed
 *      action name, a fixed error code, `outcome` (`proceeded` or `refused`)
 *      and a sha256 of the original detail. Never the raw detail, never an
 *      error message, never an object id that is not a plain token. It is
 *      tried twice.
 *   3. If both of those fail too (the database is down, so nothing can be
 *      appended), the loss goes to `audit.write_lost` through the logger: the
 *      platform log line always, and an `app_logs` row when that can still be
 *      written. `audit-verify` and `GET /api/v1/admin/audit/heads` count
 *      those rows. That is the one case the chain itself cannot show.
 *
 * Two modes, and the caller picks one by which function it calls:
 *
 *   - `recordAudit`, fail-OPEN: the request goes on, the trace is in the
 *     chain. Most actions.
 *   - `auditedTx`, fail-CLOSED: the mutation and its audit row share ONE
 *     transaction. If the row cannot be written the mutation rolls back, the
 *     failure row says `outcome: refused`, and the caller gets
 *     `AuditUnavailableError` (503 `audit_unavailable`). A consequential act
 *     is never left done and unrecorded. `recordAuditRequired` is the same
 *     contract for an act that is not a database write (an outbound call):
 *     it writes the row FIRST and throws instead of letting the act happen.
 *
 * This file has no database import: the transaction runner and the logger
 * are passed in (`makeAuditWriter`), so scripts/audit-write-failed-check.mjs
 * drives the real code with an in-memory chain and injected failures.
 * src/lib/audit.ts wires it to db.ts and logger.ts.
 */

export interface RecordAuditActor {
  id: string | null;
  handle: string | null;
  kind: string | null;
}

/**
 * What every recordAudit call needs beyond the action itself: who is asking,
 * and the request they are asking from. Build one with `auditCtx(req, actor)`
 * (src/lib/audit.ts) at the top of a handler, or by hand for a caller with no
 * request (a server action, a scheduled script).
 */
export interface AuditCtx {
  actor: RecordAuditActor | null;
  requestId?: string | null;
  ip?: string | null;
  tenant?: string;
}

export interface RecordAuditInput {
  action: string;
  objectType?: string | null;
  objectId?: string | null;
  projectKey?: string | null;
  roomKey?: string | null;
  detail?: Record<string, unknown> | null;
}

/** The one statement-runner shape both db.ts's `tx` client and the test's fake provide. */
export interface AuditTxClient {
  q: (text: string, params?: unknown[]) => Promise<unknown[]>;
  q1: (text: string, params?: unknown[]) => Promise<unknown>;
}

export type AuditTxRunner = <T>(fn: (c: AuditTxClient) => Promise<T>) => Promise<T>;

export interface AuditWriterDeps {
  tx: AuditTxRunner;
  /** Error-level log line. Never throws (the logger already guarantees that); a throw here is swallowed anyway. */
  log: (event: string, message: string, fields: Record<string, unknown>) => void;
  /** Test seam; `new Date()` otherwise. */
  now?: () => Date;
}

export const DEFAULT_TENANT = 'default';
export const WRITE_FAILED_ACTION = AUDIT_WRITE_FAILED_ACTION;
export const WRITE_LOST_EVENT = 'audit.write_lost';
export type WriteFailedOutcome = 'proceeded' | 'refused';

/**
 * A consequential action whose audit row could not be written, refused
 * rather than done unrecorded (#466). Extends HttpError so every route that
 * already turns `instanceof HttpError` into `fail(status, code, message)`
 * answers 503 with no change. The message is fixed text: nothing from the
 * failed write (its detail, the database's error) reaches the caller.
 */
export class AuditUnavailableError extends HttpError {
  action: string;

  constructor(action: string) {
    super(503, 'audit_unavailable',
      'This action was refused because its audit record could not be written. Try again shortly.');
    this.action = safeAction(action);
  }
}

/* ------------------------------------------------- building the failure row */

const ACTION_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
const TOKEN_RE = /^[A-Za-z0-9_.:@/-]+$/;

/** An action name as stored on a failure row: only the dotted lowercase names the code uses, else `invalid`. */
export function safeAction(action: unknown): string {
  return typeof action === 'string' && action.length <= 64 && ACTION_RE.test(action) ? action : 'invalid';
}

/** A short plain token (a key, a uuid, a handle) or null. Anything else is not copied onto a failure row. */
function safeToken(v: unknown, max = 128): string | null {
  return typeof v === 'string' && v.length > 0 && v.length <= max && TOKEN_RE.test(v) ? v : null;
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * A fixed, enumerable code for why a write failed. Never the error message:
 * a normaliser message names detail paths (keys that can come from a request
 * body) and a database message can quote values.
 */
export function auditErrorCode(err: unknown): string {
  const e = err as { message?: unknown; code?: unknown } | null;
  if (e && typeof e.message === 'string' && e.message.startsWith('audit-chain:')) return 'detail_not_json';
  const code = e?.code;
  if (typeof code === 'string') {
    if (/^[0-9A-Z]{5}$/.test(code)) return `pg_${code}`; // SQLSTATE
    if (/^E[A-Z0-9_]{2,31}$/.test(code)) return `sys_${code}`; // ECONNREFUSED, ETIMEDOUT
  }
  return 'unknown';
}

/**
 * sha256 of the detail the failed write was given, so an operator holding a
 * candidate copy (a request log, a replay) can show it is the one that was
 * lost, without the failure row carrying it.
 *
 * `canonical`: the detail normalised and canonicalised exactly as a
 * successful write would have hashed it. `lossy`: it had no single JSON form
 * (the normaliser refused it), so this is a best-effort `JSON.stringify`
 * with bigints written as `<digits>n`; reproducible for the same input, not
 * comparable to anything else. `null`: not even that (a cycle).
 */
export function detailDigest(detail: unknown): { sha256: string | null; form: 'canonical' | 'lossy' | null } {
  try {
    return { sha256: sha256Hex(canonicalJson(normalizeAuditDetail(detail ?? {}))), form: 'canonical' };
  } catch {
    try {
      const s = JSON.stringify(detail ?? {}, (_k, v) => (typeof v === 'bigint' ? `${v.toString()}n` : v));
      return typeof s === 'string' ? { sha256: sha256Hex(s), form: 'lossy' } : { sha256: null, form: null };
    } catch {
      return { sha256: null, form: null };
    }
  }
}

/**
 * The `audit.write_failed` row for a failed write. Every value is built here,
 * from a fixed vocabulary or a hash: an action name that is not a plain
 * dotted name becomes `invalid`, an object id, project or room key that is
 * not a plain token is replaced by its sha256 (or dropped), and `detail`
 * never travels. That is what keeps this path from being a way to put
 * arbitrary content in the chain under the cover of a failure.
 */
export function writeFailedInput(input: RecordAuditInput, err: unknown, outcome: WriteFailedOutcome): RecordAuditInput & { detail: Record<string, unknown> } {
  const digest = detailDigest(input.detail);
  const objectId = input.objectId ?? null;
  const objectIdSafe = safeToken(objectId);
  return {
    action: WRITE_FAILED_ACTION,
    objectType: 'audit_action',
    objectId: safeAction(input.action),
    projectKey: safeToken(input.projectKey, 64),
    roomKey: safeToken(input.roomKey, 64),
    detail: {
      failed_action: safeAction(input.action),
      object_type: safeToken(input.objectType, 64),
      object_id: objectIdSafe,
      object_id_sha256: objectId !== null && objectIdSafe === null ? sha256Hex(String(objectId)) : null,
      error_code: auditErrorCode(err),
      outcome,
      detail_sha256: digest.sha256,
      detail_digest: digest.form,
    },
  };
}

/* ---------------------------------------------------------- the one insert */

/**
 * Append one row to the tenant's chain, inside the caller's transaction.
 * `detail` must already be `normalizeAuditDetail`'s output (#464): the hash
 * and the insert use that same object.
 *
 * The advisory lock serialises every writer for this tenant: hashtext() is
 * Postgres's own stable string hash, and the 'audit:' prefix keeps this
 * lock's key space away from any other advisory lock this app takes. Held to
 * the end of the transaction, so in `auditedTx` it is taken last, after the
 * mutation, and held only for the insert and the commit.
 */
export async function insertAuditRow(
  c: AuditTxClient, ctx: AuditCtx, input: RecordAuditInput, detail: Record<string, unknown>, now: Date = new Date()
): Promise<void> {
  const tenant = ctx.tenant ?? DEFAULT_TENANT;
  await c.q(`select pg_advisory_xact_lock(hashtext('audit:' || $1::text))`, [tenant]);

  const last = await c.q1(
    `select seq, hash from squareup.audit_events where tenant = $1 order by seq desc limit 1`,
    [tenant]
  ) as { seq: string | number; hash: string } | null;
  const seq = last ? Number(last.seq) + 1 : 1;
  const prevHash = last?.hash ?? null;
  const at = now.toISOString();

  const actor: RecordAuditActor = {
    id: ctx.actor?.id ?? null,
    handle: ctx.actor?.handle ?? null,
    kind: ctx.actor?.kind ?? null,
  };
  const object = (input.objectType != null || input.objectId != null)
    ? { type: input.objectType ?? null, id: input.objectId ?? null }
    : null;
  const hash = computeAuditHash({
    tenant, seq, at, actor, action: input.action, object,
    project: input.projectKey ?? null,
    room: input.roomKey ?? null,
    request_id: ctx.requestId ?? null,
    detail,
    prev_hash: prevHash,
  });

  await c.q(
    `insert into squareup.audit_events
       (tenant, seq, at, actor_id, actor_handle, actor_kind, action, object_type, object_id,
        project_key, room_key, request_id, ip, detail, prev_hash, hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16)`,
    [
      tenant, seq, at,
      actor.id, actor.handle, actor.kind,
      input.action, input.objectType ?? null, input.objectId ?? null,
      input.projectKey ?? null, input.roomKey ?? null, ctx.requestId ?? null,
      ctx.ip ?? null, JSON.stringify(detail), prevHash, hash,
    ]
  );
}

/* ---------------------------------------------------------------- writers */

export interface AuditWriter {
  recordAudit: (ctx: AuditCtx, input: RecordAuditInput) => Promise<boolean>;
  recordAuditRequired: (ctx: AuditCtx, input: RecordAuditInput) => Promise<void>;
  auditedTx: <T>(ctx: AuditCtx, work: (c: AuditTxClient) => Promise<AuditedWork<T>>) => Promise<T>;
}

/** What `auditedTx`'s work returns: its result, and the audit row to write with it (null: nothing happened worth a row, e.g. a no-op). */
export interface AuditedWork<T> {
  value: T;
  audit: RecordAuditInput | null;
}

export function makeAuditWriter(deps: AuditWriterDeps): AuditWriter {
  const now = deps.now ?? (() => new Date());
  const log = (event: string, message: string, fields: Record<string, unknown>) => {
    try { deps.log(event, message, fields); } catch { /* a logger failure must not become an audit failure */ }
  };

  /**
   * The failure trace. Never throws. True when the `audit.write_failed` row
   * is in the chain, false when it too was lost (logged as
   * `audit.write_lost`).
   */
  async function traceFailure(ctx: AuditCtx, input: RecordAuditInput, err: unknown, outcome: WriteFailedOutcome): Promise<boolean> {
    const tenant = ctx.tenant ?? DEFAULT_TENANT;
    const failed = writeFailedInput(input, err, outcome);
    const fields = {
      action: failed.detail.failed_action, error_code: failed.detail.error_code, outcome, tenant,
      object_type: failed.detail.object_type, object_id: failed.detail.object_id,
    };
    // The log line keeps the database's own message (truncated) for whoever
    // is debugging: app_logs is an internal operational log, not the chain,
    // and the chain row above carries only the code.
    const raw = err instanceof Error ? err.message : String(err);
    log('audit.write_failed', `recordAudit(${failed.detail.failed_action}) failed (${failed.detail.error_code}): ${raw.slice(0, 300)}`, fields);

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await deps.tx((c) => insertAuditRow(c, ctx, failed, failed.detail, now()));
        return true;
      } catch (e) {
        lastErr = e;
      }
    }
    log(WRITE_LOST_EVENT,
      `audit row for ${failed.detail.failed_action} AND its audit.write_failed row could not be written (${auditErrorCode(lastErr)}); the chain cannot show this loss`,
      { ...fields, trace_error_code: auditErrorCode(lastErr) });
    return false;
  }

  async function recordAudit(ctx: AuditCtx, input: RecordAuditInput): Promise<boolean> {
    try {
      const detail = normalizeAuditDetail(input.detail ?? {});
      await deps.tx((c) => insertAuditRow(c, ctx, input, detail, now()));
      return true;
    } catch (err) {
      await traceFailure(ctx, input, err, 'proceeded');
      return false;
    }
  }

  async function recordAuditRequired(ctx: AuditCtx, input: RecordAuditInput): Promise<void> {
    try {
      const detail = normalizeAuditDetail(input.detail ?? {});
      await deps.tx((c) => insertAuditRow(c, ctx, input, detail, now()));
    } catch (err) {
      await traceFailure(ctx, input, err, 'refused');
      throw new AuditUnavailableError(input.action);
    }
  }

  async function auditedTx<T>(ctx: AuditCtx, work: (c: AuditTxClient) => Promise<AuditedWork<T>>): Promise<T> {
    // A holder, not `let`s: TS narrows a `let` assigned only inside a
    // closure to its initial value at the catch below.
    const failed: { input: RecordAuditInput | null; err: unknown } = { input: null, err: null };
    try {
      return await deps.tx(async (c) => {
        const { value, audit } = await work(c);
        if (audit) {
          try {
            await insertAuditRow(c, ctx, audit, normalizeAuditDetail(audit.detail ?? {}), now());
          } catch (e) {
            failed.input = audit;
            failed.err = e;
            throw e;
          }
        }
        return value;
      });
    } catch (e) {
      // Only the audit half is turned into a 503. The work's own errors
      // (a 404, a constraint the mutation hit) and a failed commit propagate
      // as they always did: in each of those the whole transaction rolled
      // back, the audit row with it, and nothing happened to record.
      if (failed.input) {
        await traceFailure(ctx, failed.input, failed.err, 'refused');
        throw new AuditUnavailableError(failed.input.action);
      }
      throw e;
    }
  }

  return { recordAudit, recordAuditRequired, auditedTx };
}
