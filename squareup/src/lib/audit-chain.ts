import { createHash } from 'node:crypto';

/**
 * The audit chain's hash function: the pure half (SQ-987 slice 1,
 * redeye_squareup#272).
 *
 * No imports beyond node's crypto, same discipline as caver-alert.ts and
 * caver-sync-plan.ts, so scripts/audit-chain-check.mjs can run this under
 * `node --experimental-strip-types` with no database and no bundler. This is
 * the ONE thing a chain has to get right: the same fields, in the same order,
 * every time, or two runs of recordAudit against the same row disagree about
 * its hash and every verify after that reads as a broken chain that never
 * actually broke.
 *
 * `src/lib/audit.ts` is the impure half: it reads the previous (seq, hash)
 * under an advisory lock, calls `computeAuditHash` here, and writes the row.
 * That split is what lets this file be pinned with fixed vectors instead of a
 * live Postgres connection.
 */

/** What one row's hash commits to. Every field plain JSON (`detail` through `normalizeAuditDetail` first, #464), nothing that would make two honest recordAudit calls for the same fact disagree. */
export interface AuditHashInput {
  tenant: string;
  seq: number;
  at: string;
  actor: { id: string | null; handle: string | null; kind: string | null } | null;
  action: string;
  object: { type: string | null; id: string | null } | null;
  project: string | null;
  room: string | null;
  request_id: string | null;
  detail: unknown;
  prev_hash: string | null;
}

/**
 * A value to its canonical JSON string: object keys sorted, everywhere,
 * recursively; arrays keep their given order, since order is meaningful
 * there and never is for an object's keys. `JSON.stringify` alone is not
 * this: it preserves INSERTION order on an object, so the same logical
 * record built by two different call sites (a different field written
 * first) would already serialise differently before a single byte of the
 * chain is involved.
 *
 * Deliberately strict about what it accepts: a function, a symbol, a bigint,
 * a non-finite number, or any object that is not a plain object or array
 * (a Date, a Map, a Buffer, a class instance) would either be silently
 * dropped, serialise as `null`, or serialise differently here than in the
 * stored jsonb, any of which lets two different inputs hash the same or the
 * stored row disagree with its own hash. Throwing here is a bug caught at the
 * call site, not a chain that looks fine and is not. Until 0.106.1 a Date was
 * NOT refused: it has no own keys and hashed as `{}` while the row stored its
 * ISO string (redeye_squareup#464); `verifyAuditRowHash`'s legacy path is how
 * rows written that way are told apart from tampering.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'boolean') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error(`audit-chain: cannot canonicalize non-finite number ${String(value)}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  if (t === 'object') {
    if (!isPlainObject(value as object)) {
      throw new Error(`audit-chain: cannot canonicalize a ${describe(value)}; normalize it first (normalizeAuditDetail)`);
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return `{${parts.join(',')}}`;
  }
  throw new Error(`audit-chain: cannot canonicalize a value of type ${t}`);
}

/**
 * True for an object `canonicalJson` and `normalizeAuditDetail` may walk: a
 * literal or `JSON.parse` result (prototype `Object.prototype`) or a
 * prototype-less bag. Everything else (Date, Map, Set, Buffer, a typed array,
 * RegExp, Error, a boxed primitive, any class instance) serialises one way
 * under `JSON.stringify` (its `toJSON`, or `{}`) and another way under a walk
 * of its own keys, which is exactly the split behind #464.
 */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  const ctor = (Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null)?.constructor?.name;
  return ctor ? `${ctor} instance` : 'non-plain object';
}

const MAX_DETAIL_DEPTH = 64;

function normalizeAt(value: unknown, path: string, depth: number): unknown {
  if (depth > MAX_DETAIL_DEPTH) {
    throw new Error(`audit-chain: ${path} nests deeper than ${MAX_DETAIL_DEPTH} levels (a cycle?)`);
  }
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error(`audit-chain: ${path} is a non-finite number (${String(value)})`);
    }
    // -0 is stored by JSON.stringify (and so by jsonb) as 0: hash what is stored.
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error(`audit-chain: ${path} is an invalid Date`);
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => {
      if (v === undefined) throw new Error(`audit-chain: ${path}[${i}] is undefined (an array slot cannot be omitted)`);
      return normalizeAt(v, `${path}[${i}]`, depth + 1);
    });
  }
  if (t === 'object' && isPlainObject(value as object)) {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src)) {
      const v = src[k];
      // Omitted, exactly as JSON.stringify (and so the stored jsonb) omits
      // it, so the hash commits to the key being absent, not to a `null`
      // the row does not hold.
      if (v === undefined) continue;
      // defineProperty, not `out[k] =`: a `__proto__` key from a parsed
      // request body is an own property there and must stay one here.
      Object.defineProperty(out, k, {
        value: normalizeAt(v, `${path}.${k}`, depth + 1), enumerable: true, writable: true, configurable: true,
      });
    }
    return out;
  }
  throw new Error(
    `audit-chain: ${path} is a ${t === 'object' ? describe(value) : t}, which has no single JSON form; convert it explicitly at the call site`
  );
}

/**
 * The one shape an audit row's `detail` is hashed AND stored as
 * (redeye_squareup#464). `recordAudit` calls this once, then hashes the
 * result and inserts `JSON.stringify` of that SAME result, so what the hash
 * commits to is what the verifier reads back out of jsonb.
 *
 * - A valid `Date` becomes its `toISOString()` (what `JSON.stringify` stored
 *   anyway); an invalid one throws.
 * - An object property whose value is `undefined` is omitted, as
 *   `JSON.stringify` omits it. An `undefined` array slot throws.
 * - `-0` becomes `0`.
 * - Anything else that is not a string, finite number, boolean, null, array
 *   or plain object THROWS, naming the path: bigint, function, symbol, Map,
 *   Set, Buffer, typed arrays, RegExp, boxed primitives, class instances.
 *   Each has a `JSON.stringify` form that differs from a walk of its own
 *   keys, so guessing one here would reopen #464 for the next writer.
 */
export function normalizeAuditDetail(detail: unknown): Record<string, unknown> {
  if (detail === null || detail === undefined) return {};
  if (typeof detail !== 'object' || Array.isArray(detail) || !isPlainObject(detail)) {
    throw new Error(`audit-chain: detail must be a plain object, got ${Array.isArray(detail) ? 'an array' : `a ${describe(detail)}`}`);
  }
  return normalizeAt(detail, 'detail', 0) as Record<string, unknown>;
}

/**
 * sha256, hex, of the canonical JSON of the fields listed on `AuditHashInput`
 * (no prefix: same convention as `hashApiKey` in auth.ts, not the `sha256:`
 * one caver-evidence.ts's locker digest uses, since this hash is never shown
 * back to Caver, only compared against itself by the verify script).
 *
 * Determinism is the whole contract: the same logical fields, however they
 * were assembled, must produce the same hash every time, so `recordAudit`
 * building the object literally and a verify script rebuilding it from a
 * fetched row agree.
 *
 * `version` (redeye_squareup#464): 2, the default and what `recordAudit`
 * writes from 0.106.1 on, adds `"v":2` to the hashed object; 1 is the
 * pre-0.106.1 form with no `v`, which the verifier still recomputes for rows
 * written before the fix. The tag is INSIDE the hash, so a row cannot be
 * relabelled from one version to the other without its hash breaking, and a
 * v2 row is cryptographic proof that the fixed writer wrote it: that is what
 * closes the legacy window in `verifyAuditChain`.
 */
export function computeAuditHash(input: AuditHashInput, version: AuditHashVersion = AUDIT_HASH_VERSION): string {
  if (version !== 1 && version !== 2) throw new Error(`audit-chain: unknown hash version ${String(version)}`);
  const fields: Record<string, unknown> = {
    tenant: input.tenant,
    seq: input.seq,
    at: input.at,
    actor: input.actor,
    action: input.action,
    object: input.object,
    project: input.project,
    room: input.room,
    request_id: input.request_id,
    detail: input.detail ?? null,
    prev_hash: input.prev_hash,
  };
  if (version >= 2) fields.v = version;
  const canon = canonicalJson(fields);
  return createHash('sha256').update(canon, 'utf8').digest('hex');
}

export type AuditHashVersion = 1 | 2;
/** What `recordAudit` writes. 1 = before 0.106.1 (#464), 2 = from 0.106.1. */
export const AUDIT_HASH_VERSION: AuditHashVersion = 2;
/** The release that stopped writing Dates into the hash as `{}`; named in every legacy report. */
export const LEGACY_DATE_FIX = 'fixed in 0.106.1+, #464';

/* ------------------------------------------------------------ verifying */

/**
 * Exactly the string `Date.prototype.toISOString` produces (four-digit or
 * signed six-digit year, milliseconds, `Z`). Only a string of this shape can
 * have been a Date when a pre-0.106.1 writer hashed it, because the stored
 * jsonb holds what `JSON.stringify` made of the Date, and that is this.
 */
const ISO_FROM_DATE = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Past this many ISO-looking fields in one row, only "all of them were Dates" is tried, not every subset (2^n hashes). */
const MAX_LEGACY_SUBSET_FIELDS = 8;

type Path = (string | number)[];

function isoDatePaths(value: unknown, path: Path = [], out: Path[] = []): Path[] {
  if (typeof value === 'string') {
    if (path.length && ISO_FROM_DATE.test(value)) out.push(path);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => isoDatePaths(v, [...path, i], out));
  } else if (value !== null && typeof value === 'object') {
    for (const k of Object.keys(value)) isoDatePaths((value as Record<string, unknown>)[k], [...path, k], out);
  }
  return out;
}

function withEmptyObjectsAt(value: unknown, paths: Path[]): unknown {
  const clone = JSON.parse(JSON.stringify(value)) as unknown;
  for (const p of paths) {
    let node = clone as Record<string | number, unknown>;
    for (let i = 0; i < p.length - 1; i++) node = node[p[i]] as Record<string | number, unknown>;
    // defineProperty, not `=`: a stored `__proto__` key is an own property.
    Object.defineProperty(node, p[p.length - 1], { value: {}, enumerable: true, writable: true, configurable: true });
  }
  return clone;
}

function pathLabel(p: Path): string {
  return p.map((s, i) => (typeof s === 'number' ? `[${s}]` : i === 0 ? s : `.${s}`)).join('');
}

/** A row's hash verdict. `legacy` is neither ok nor tampered: see `verifyAuditRowHash`. */
export type AuditRowVerdict =
  | { status: 'ok'; version: AuditHashVersion }
  | { status: 'legacy'; fields: string[] }
  | { status: 'mismatch' };

/**
 * Does `stored` match this row's own fields, and how (redeye_squareup#464).
 *
 * 1. v2 (the current writer), then v1 (any writer before 0.106.1), each over
 *    the row exactly as stored: `ok`. Both commit to every field.
 * 2. Only when `allowLegacy`: the known pre-0.106.1 defect. A writer that
 *    put a JS Date in `detail` hashed it as `{}` but stored its ISO string.
 *    Every detail leaf that is EXACTLY a `toISOString()` string is a
 *    candidate; each non-empty subset of them is replaced by `{}` and
 *    rehashed as v1. A match is `legacy`, naming those fields. Those fields
 *    were never covered by the hash, so their CURRENT values are not
 *    attested by anything; every other field of the row still is, because
 *    it took part in the matching hash.
 * 3. Otherwise `mismatch`: tampering, corruption, or a writer bug, which the
 *    caller reports as a break.
 */
export function verifyAuditRowHash(
  input: AuditHashInput, stored: string, opts: { allowLegacy: boolean }
): AuditRowVerdict {
  if (computeAuditHash(input, 2) === stored) return { status: 'ok', version: 2 };
  if (computeAuditHash(input, 1) === stored) return { status: 'ok', version: 1 };
  if (!opts.allowLegacy) return { status: 'mismatch' };

  const paths = isoDatePaths(input.detail ?? null);
  if (!paths.length) return { status: 'mismatch' };
  const subsets: Path[][] = [];
  if (paths.length > MAX_LEGACY_SUBSET_FIELDS) {
    subsets.push(paths);
  } else {
    for (let mask = 1; mask < 1 << paths.length; mask++) {
      subsets.push(paths.filter((_, i) => mask & (1 << i)));
    }
    // Most likely first: the defect replaced every Date, so "all of them" usually wins.
    subsets.sort((a, b) => b.length - a.length);
  }
  for (const subset of subsets) {
    const detail = withEmptyObjectsAt(input.detail, subset);
    if (computeAuditHash({ ...input, detail }, 1) === stored) {
      return { status: 'legacy', fields: subset.map(pathLabel) };
    }
  }
  return { status: 'mismatch' };
}

/** One `squareup.audit_events` row as read back for verification, `at` already as `toISOString()`. */
export interface StoredAuditRow {
  seq: number;
  at: string;
  actor_id: string | null;
  actor_handle: string | null;
  actor_kind: string | null;
  action: string;
  object_type: string | null;
  object_id: string | null;
  project_key: string | null;
  room_key: string | null;
  request_id: string | null;
  detail: unknown;
  prev_hash: string | null;
  hash: string;
}

export interface AuditChainReport {
  ok: boolean;
  checked: number;
  /** Last seq verified (ok or legacy) before any break; `startSeq - 1` when none. */
  lastSeq: number;
  v1: number;
  v2: number;
  legacy: { seq: number; action: string; fields: string[] }[];
  /** Seq of the first v2 row in this walk, after which the legacy path is closed. */
  legacyClosedAt: number | null;
  /**
   * Verified `audit.write_failed` rows (#466): each one is an audit row that
   * could not be written, in the chain in its place. Counted only once the
   * row itself verified, so a forged one is a break, not a count. Not a
   * break: the chain is intact, and these say where it is incomplete.
   */
  writeFailed: { seq: number; failed_action: string; outcome: string; error_code: string }[];
  broken: { seq: number; reason: string } | null;
}

/** The action a failed audit write leaves in the chain in its place; mirrored as WRITE_FAILED_ACTION in audit-write.ts. */
export const AUDIT_WRITE_FAILED_ACTION = 'audit.write_failed';

/**
 * Walk rows in seq order from `startSeq` with `startPrevHash` as the expected
 * first `prev_hash`; pure, so scripts/audit-legacy-check.mjs runs it with no
 * database.
 *
 * THE LEGACY GATE. The legacy path (`verifyAuditRowHash` step 2) is open only
 * until the first row in the walk that verifies as v2. Nothing older than
 * 0.106.1 can produce a v2 hash and the tag is inside the hash, so the first
 * v2 row marks, per tenant and cryptographically, the point from which the
 * fixed writer is the one writing. Every row after it must verify strictly
 * (v2, or v1 from a not-yet-upgraded instance during a rolling deploy, which
 * still commits to every field). A date-only seq or `at` cutoff was the
 * alternative and was rejected: each install upgrades at its own time, and
 * `at` comes from the app's clock, so any fixed constant is wrong for
 * somebody. Even inside the window a legacy match needs the stored hash to
 * equal a v1 hash with those fields as `{}`, which a v2 writer never makes.
 */
export function verifyAuditChain(
  tenant: string, rows: StoredAuditRow[], startSeq: number, startPrevHash: string | null
): AuditChainReport {
  const report: AuditChainReport = {
    ok: true, checked: 0, lastSeq: startSeq - 1, v1: 0, v2: 0, legacy: [], legacyClosedAt: null, writeFailed: [], broken: null,
  };
  let prevHash = startPrevHash;
  for (const row of rows) {
    const seq = Number(row.seq);
    if (seq !== report.lastSeq + 1) {
      report.broken = { seq, reason: `gap in the sequence: expected seq ${report.lastSeq + 1}, got ${seq}` };
      break;
    }
    const rowPrevHash = row.prev_hash ?? null;
    if (rowPrevHash !== prevHash) {
      report.broken = {
        seq,
        reason: `prev_hash does not match the row before it (row says ${rowPrevHash ?? 'null'}, the chain has ${prevHash ?? 'null'})`,
      };
      break;
    }
    const actor = { id: row.actor_id ?? null, handle: row.actor_handle ?? null, kind: row.actor_kind ?? null };
    const object = (row.object_type != null || row.object_id != null)
      ? { type: row.object_type ?? null, id: row.object_id ?? null }
      : null;
    const verdict = verifyAuditRowHash({
      tenant, seq, at: row.at, actor, action: row.action, object,
      project: row.project_key ?? null, room: row.room_key ?? null, request_id: row.request_id ?? null,
      detail: row.detail ?? {}, prev_hash: rowPrevHash,
    }, row.hash, { allowLegacy: report.legacyClosedAt === null });
    report.checked++;
    if (verdict.status === 'mismatch') {
      report.broken = {
        seq,
        reason: report.legacyClosedAt === null
          ? `hash mismatch: stored ${row.hash} matches neither the row's own fields nor the known pre-0.106.1 Date defect (#464)`
          : `hash mismatch: stored ${row.hash} does not match the row's own fields (the #464 legacy path is closed: seq ${report.legacyClosedAt} was already written by the fixed writer)`,
      };
      break;
    }
    if (row.action === AUDIT_WRITE_FAILED_ACTION) {
      const d = (row.detail ?? {}) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === 'string' ? v : 'unknown');
      report.writeFailed.push({ seq, failed_action: str(d.failed_action), outcome: str(d.outcome), error_code: str(d.error_code) });
    }
    if (verdict.status === 'legacy') {
      report.legacy.push({ seq, action: row.action, fields: verdict.fields });
    } else if (verdict.version === 2) {
      report.v2++;
      if (report.legacyClosedAt === null) report.legacyClosedAt = seq;
    } else {
      report.v1++;
    }
    prevHash = row.hash;
    report.lastSeq = seq;
  }
  report.ok = report.broken === null;
  return report;
}
