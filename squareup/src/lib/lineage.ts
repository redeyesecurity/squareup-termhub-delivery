// Extensions required, not style: scripts/lineage-check.mjs loads this file
// under `node --experimental-strip-types`, which strips rather than compiles a
// module's imports, so an extensionless specifier is ERR_MODULE_NOT_FOUND
// (same note as audit.ts and db.ts).
import { createHash } from 'node:crypto';
import { canonicalJson } from './audit-chain.ts';

/**
 * Inference gate, slice 1: what produced a result, bound to the result
 * (SQ-1516, part of SQ-1513). The pure half; no database, so
 * scripts/lineage-check.mjs can pin it.
 *
 * WHAT THIS CAN AND CANNOT PROVE. The server never sees which model wrote a
 * text. It does see who wrote it (the key), when, under which request id, and
 * the exact bytes stored. So lineage has two halves and this module keeps them
 * apart rather than letting one read as the other:
 *
 * - DECLARED, asserted by the writer: `model`, `model_version`, `task`, `read`.
 * - OBSERVED, known to the server: the actor, the request id, the time (all
 *   already on the audit row) and `content_sha256`, computed here from the
 *   stored body, never accepted from the client.
 *
 * SIGNING. `lineage_digest` commits to the declared half and the content hash
 * together, and it goes into the `audit_events` detail of the write. That row
 * is hash-chained and anchored, so the claim cannot be rewritten or disowned
 * after the fact, and a body edited in the database stops matching its digest.
 * No second signing mechanism: the chain already is one.
 *
 * What signing does NOT do is stop a writer lying at write time. That is the
 * adversarial case SQ-1516 names, and the honest answer is to make a lie
 * checkable, not impossible: a later slice cross-checks `read` against what the
 * same key actually fetched. Until then a declared lineage is a signed CLAIM,
 * and every surface that shows it should say "declared".
 *
 * Absent lineage is recorded, not refused. Refusing now would take writes off
 * a fleet that has never been asked for it, the same reasoning the card uses
 * for enforcing narrowly (docs/AGENT-ASSURANCE.md). An agent write with no
 * lineage reads as `undeclared`, which is a fact a reader can weigh; a
 * person's reads as `not_applicable`.
 */

export const LINEAGE_VERSION = 1;
export const INVALID_LINEAGE_CODE = 'invalid_lineage';

export const LINEAGE_LIMITS = {
  model: 120,
  model_version: 120,
  task: 200,
  readItems: 50,
  readItem: 500,
} as const;

const ALLOWED_KEYS = ['model', 'model_version', 'task', 'read'] as const;

export interface Lineage {
  model: string;
  model_version: string | null;
  task: string;
  read: string[];
}

export type LineageState = 'declared' | 'undeclared' | 'not_applicable';

export type ParsedLineage =
  | { ok: true; state: LineageState; lineage: Lineage | null }
  | { ok: false; code: typeof INVALID_LINEAGE_CODE; message: string };

/** What goes on the event payload and the audit detail. One shape for both. */
export interface LineageRecord {
  lineage_state: LineageState;
  lineage: Lineage | null;
  content_sha256: string;
  lineage_digest: string | null;
}

// C0 controls and DEL. A newline inside a model name or task id is never
// legitimate and is how a forged second line gets into a log or a room echo.
const CONTROL = /[\u0000-\u001f\u007f]/;

function refuse(message: string): ParsedLineage {
  return { ok: false, code: INVALID_LINEAGE_CODE, message };
}

function boundedString(v: unknown, field: string, max: number): string | { error: string } {
  if (typeof v !== 'string') return { error: `\`lineage.${field}\` must be a string.` };
  const s = v.trim();
  if (!s) return { error: `\`lineage.${field}\` must not be empty.` };
  if (s.length > max) return { error: `\`lineage.${field}\` is over ${max} characters.` };
  if (CONTROL.test(s)) return { error: `\`lineage.${field}\` contains a control character.` };
  return s;
}

/**
 * Validate a client-supplied `lineage`. Strict on purpose: an unknown key is
 * refused rather than dropped, because a silently dropped `modle` would store
 * a lineage that reads as complete and is not, and the writer would never find
 * out.
 */
export function parseLineage(raw: unknown, actorKind: string | null | undefined): ParsedLineage {
  if (raw === undefined || raw === null) {
    return { ok: true, state: actorKind === 'agent' ? 'undeclared' : 'not_applicable', lineage: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return refuse('`lineage` must be an object: {model, model_version?, task, read?}.');
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !(ALLOWED_KEYS as readonly string[]).includes(k));
  if (unknown.length) {
    return refuse(`\`lineage\` has unknown field(s): ${unknown.sort().join(', ')}. Allowed: ${ALLOWED_KEYS.join(', ')}.`);
  }

  const model = boundedString(obj.model, 'model', LINEAGE_LIMITS.model);
  if (typeof model !== 'string') return refuse(model.error);
  const task = boundedString(obj.task, 'task', LINEAGE_LIMITS.task);
  if (typeof task !== 'string') return refuse(task.error);

  let modelVersion: string | null = null;
  if (obj.model_version !== undefined && obj.model_version !== null) {
    const mv = boundedString(obj.model_version, 'model_version', LINEAGE_LIMITS.model_version);
    if (typeof mv !== 'string') return refuse(mv.error);
    modelVersion = mv;
  }

  const read: string[] = [];
  if (obj.read !== undefined && obj.read !== null) {
    if (!Array.isArray(obj.read)) return refuse('`lineage.read` must be an array of strings.');
    if (obj.read.length > LINEAGE_LIMITS.readItems) {
      return refuse(`\`lineage.read\` has more than ${LINEAGE_LIMITS.readItems} entries.`);
    }
    for (let i = 0; i < obj.read.length; i++) {
      const r = boundedString(obj.read[i], `read[${i}]`, LINEAGE_LIMITS.readItem);
      if (typeof r !== 'string') return refuse(r.error);
      read.push(r);
    }
  }

  return { ok: true, state: 'declared', lineage: { model, model_version: modelVersion, task, read } };
}

/** sha256 hex of the stored body, UTF-8. Computed by the server, never taken from the client. */
export function contentSha256(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/**
 * The commitment: declared lineage and content hash together, versioned, over
 * the same canonical JSON the audit chain uses, so a verifier rebuilding it
 * from a fetched row cannot disagree about key order.
 */
export function lineageDigest(lineage: Lineage, contentSha: string): string {
  const canon = canonicalJson({ v: LINEAGE_VERSION, lineage, content_sha256: contentSha });
  return createHash('sha256').update(canon, 'utf8').digest('hex');
}

/** Build the record for a write. `parsed` must be an ok parse. */
export function lineageRecord(parsed: Extract<ParsedLineage, { ok: true }>, body: string): LineageRecord {
  const content_sha256 = contentSha256(body);
  return {
    lineage_state: parsed.state,
    lineage: parsed.lineage,
    content_sha256,
    lineage_digest: parsed.lineage ? lineageDigest(parsed.lineage, content_sha256) : null,
  };
}

export type LineageVerdict =
  | { ok: true; state: LineageState }
  | { ok: false; reason: 'body_changed' | 'lineage_changed' | 'malformed' };

/**
 * Re-derive a stored record against the body as it reads now. `body_changed`
 * means the text is not what was written; `lineage_changed` means the declared
 * half or the digest was altered after the fact. Either way the reader is told,
 * which is the whole point of the gate.
 */
export function verifyLineage(rec: unknown, body: string): LineageVerdict {
  if (!rec || typeof rec !== 'object') return { ok: false, reason: 'malformed' };
  const r = rec as Partial<LineageRecord>;
  if (typeof r.content_sha256 !== 'string') return { ok: false, reason: 'malformed' };
  if (r.content_sha256 !== contentSha256(body)) return { ok: false, reason: 'body_changed' };
  if (r.lineage_state === 'declared') {
    if (!r.lineage || typeof r.lineage_digest !== 'string') return { ok: false, reason: 'malformed' };
    // Digest the stored object exactly as it reads, never a re-normalised
    // copy: re-parsing would trim, so a tampered " model" would re-derive the
    // original digest and verify as untouched.
    let digest: string;
    try {
      digest = lineageDigest(r.lineage as Lineage, r.content_sha256);
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    if (digest !== r.lineage_digest) return { ok: false, reason: 'lineage_changed' };
    return { ok: true, state: 'declared' };
  }
  if (r.lineage_state === 'undeclared' || r.lineage_state === 'not_applicable') {
    if (r.lineage != null || r.lineage_digest != null) return { ok: false, reason: 'lineage_changed' };
    return { ok: true, state: r.lineage_state };
  }
  return { ok: false, reason: 'malformed' };
}
