// Extensions required, not style: scripts/audit-anchor-run.mjs (SQ-987
// slice 1) imports this file directly and Node strips rather than compiles
// a script's imports, so an extensionless specifier is a hard
// ERR_MODULE_NOT_FOUND at import time (db.ts's own comment, SQ-809;
// scripts/strip-mode-check.mjs guards it in CI).
import { tx } from './db.ts';
import { logger } from './logger.ts';
import { clientIp } from './throttle.ts';
import { canonicalJson, computeAuditHash, normalizeAuditDetail } from './audit-chain.ts';
import {
  AuditUnavailableError, makeAuditWriter, WRITE_FAILED_ACTION, WRITE_LOST_EVENT,
  type AuditCtx, type AuditedWork, type AuditTxClient, type RecordAuditActor, type RecordAuditInput,
} from './audit-write.ts';

/**
 * recordAudit: the one call every route makes to add a row to the immutable
 * audit trail (SQ-987 slice 1, redeye_squareup#272).
 *
 * Written from the ROUTE layer, one call per handler, not from a trigger:
 * only the route knows the real actor (session or API key, already resolved
 * by `guard`) and the real request id (`logger.ts`'s ambient context), and a
 * trigger firing off a table write would see neither and would also fire for
 * every internal, system-authored write this app already makes (migrations,
 * the claim reaper, the Caver receivers), which is not what this trail is
 * for.
 *
 * Every row extends a per-tenant hash chain: `hash = computeAuditHash({...,
 * prev_hash})`, where `prev_hash` is the previous row's hash for this tenant,
 * or null for the first. Getting the next (seq, hash) right under
 * concurrency is the one hard part, and it is solved with a Postgres
 * advisory lock keyed by tenant (`pg_advisory_xact_lock(hashtext(...))`),
 * held for the length of the transaction: two concurrent writers for the
 * SAME tenant serialise on it, so "read the last row, compute the next hash,
 * insert" can never interleave into a fork. Two different tenants take
 * different lock keys and never wait on each other. `unique (tenant, seq)`
 * on the table is the belt to this lock's braces: if the lock were ever
 * bypassed, the insert fails loudly instead of silently forking the chain.
 * The insert itself is `insertAuditRow` in audit-write.ts.
 *
 * WHEN A WRITE FAILS (redeye_squareup#466; detail in audit-write.ts and
 * docs/AUDIT.md). A failed insert leaves no seq gap (seq is taken from the
 * last row that exists), so the chain cannot show a lost row on its own.
 * Instead a minimal `audit.write_failed` row is appended in its place,
 * carrying the failed action name, a fixed error code, the outcome and a
 * sha256 of the detail, never the detail. If that cannot be written either,
 * the loss is logged as `audit.write_lost`, which audit-verify and the
 * admin heads endpoint count.
 *
 * Two modes:
 *   - `recordAudit` NEVER THROWS (fail-open): an audit outage must not take
 *     the product down for ordinary actions. Returns whether the row landed.
 *   - `auditedTx` / `recordAuditRequired` (fail-closed): for consequential
 *     actions, listed in docs/AUDIT.md. The act and its row commit together
 *     or not at all, and a refusal is `AuditUnavailableError`, a 503.
 */

const writer = makeAuditWriter({
  tx: tx as unknown as Parameters<typeof makeAuditWriter>[0]['tx'],
  log: (event, message, fields) => logger.error(event, message, fields),
});

/** Best-effort IP normalisation: `inet` rejects anything that is not an address, and `clientIp`'s 'unknown' fallback is not one. Better to store null than to lose the whole row over a header that was never an IP. */
function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v = ip.trim();
  if (!v || v.toLowerCase() === 'unknown') return null;
  // Loose on purpose: a real validator belongs to `inet`'s own parser, which
  // runs on every insert anyway. This only screens out the common non-IP
  // fallback so that case does not need a round trip to discover.
  if (/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(v) && (v.includes('.') || v.includes(':'))) return v;
  return null;
}

/** Build an `AuditCtx` from the request and the resolved actor, the shape every route already has after `guard`. */
export function auditCtx(req: Request, actor: RecordAuditActor | null, opts: { requestId?: string | null; tenant?: string } = {}): AuditCtx {
  return {
    actor,
    requestId: opts.requestId ?? null,
    ip: normalizeIp(clientIp(req)),
    tenant: opts.tenant,
  };
}

/**
 * Fail-open. Never throws. True when the row is in the chain; false when it
 * is not, in which case an `audit.write_failed` row (outcome `proceeded`)
 * took its place, or, if that failed too, `audit.write_lost` was logged.
 */
export function recordAudit(ctx: AuditCtx, input: RecordAuditInput): Promise<boolean> {
  return writer.recordAudit(ctx, input);
}

/**
 * Fail-closed for an act that is not a database write (an outbound call):
 * write the row FIRST, and throw `AuditUnavailableError` instead of letting
 * the act happen when it cannot be written.
 */
export function recordAuditRequired(ctx: AuditCtx, input: RecordAuditInput): Promise<void> {
  return writer.recordAuditRequired(ctx, input);
}

/**
 * Fail-closed for a database mutation: `work` runs on the transaction's
 * client and returns its value plus the audit row; both commit together. If
 * the row cannot be written the mutation rolls back, `audit.write_failed`
 * (outcome `refused`) is appended, and `AuditUnavailableError` is thrown.
 * Anything with an effect outside this transaction (a log row, an event, a
 * file) belongs AFTER this call, so a refusal leaves none of it behind.
 */
export function auditedTx<T>(ctx: AuditCtx, work: (c: AuditTxClient) => Promise<AuditedWork<T>>): Promise<T> {
  return writer.auditedTx(ctx, work);
}

/** Re-exported so a caller building a row to compare (the verify script, a test) uses the exact same canonicalisation this module does. */
export { canonicalJson, computeAuditHash, normalizeAuditDetail };
export { AuditUnavailableError, WRITE_FAILED_ACTION, WRITE_LOST_EVENT };
export type { AuditCtx, AuditedWork, AuditTxClient, RecordAuditActor, RecordAuditInput };
