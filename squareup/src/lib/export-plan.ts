/**
 * eDiscovery/FOIA export planner: the pure half (SQ-987 slice 3,
 * redeye_squareup#280).
 *
 * No imports, same discipline as src/lib/audit-chain.ts and
 * src/lib/retention-plan.ts: an export's correctness rests on three
 * questions answering identically everywhere they are asked (the API
 * route, the queued job runner, this file's own check script) --
 * "is this scope even legal to run", "does this run sync or queued", and
 * "what does the manifest for these rows look like" -- with no database
 * and no bundler in the way of pinning that on fixed vectors.
 * src/lib/exports.ts is the impure other half: it resolves a scope against
 * Postgres, gathers rows, writes the zip (src/lib/zip.ts), and deposits
 * into Caver.
 *
 * SCOPE.
 *
 * An ExportScope selects rows by up to four axes -- rooms, projects,
 * issues, actors -- ANY of which may be given, ORed together (a message is
 * in scope if its room is listed OR its project is listed OR its actor is
 * listed; see src/lib/exports.ts for how that becomes SQL), narrowed by an
 * optional [from, to) date range applied on top of whichever axes are
 * given. At least one of the four axes must be non-empty: an export with
 * only a date range and nothing else would mean "everything in this
 * window", which is a retention-purge-shaped operation this feature does
 * not do -- eDiscovery/FOIA requests name a custodian, a room, a case, or a
 * project, never "the whole tenant".
 *
 * SYNC VS QUEUED.
 *
 * `decideMode` is the one call that turns an estimated row count into
 * "run inline and return the finished export" or "queue it for the
 * shippers loop" (src/lib/exports.ts runExport, scripts/exports-run.mjs).
 * The threshold exists so a request that would take noticeable wall time
 * does not hold an admin's POST open on a serverless function with its own
 * timeout; small requests (the common case: one issue, one room, a day of
 * one project) get their bundle back in the same request.
 *
 * THE MANIFEST.
 *
 * `buildManifest` assembles the object `manifest.json` inside the zip
 * holds. It does NOT hash anything (no crypto import here); it takes an
 * already-hashed member list (src/lib/exports.ts computes each member's
 * sha256 as it is written) and arranges it deterministically. Two calls
 * with the same logical content, even if the caller gathered rows in a
 * different order (a different query plan, a different day), produce
 * byte-identical `serializeManifest` output: `members` is sorted by path,
 * and every other field is written in a fixed key order. That determinism
 * is what makes the manifest itself reproducible evidence, not just the
 * zip's raw bytes.
 *
 * `bundle_sha256` is always `null` in the manifest that ships INSIDE the
 * zip: the sha256 of the whole zip cannot be known until after the zip
 * (which contains manifest.json) is built, so embedding the real value
 * would require rewriting a file whose own bytes the value describes.
 * `src/lib/exports.ts` records the real bundle sha256 on the `exports` row
 * and in the Caver deposit instead; the manifest's field is a documented
 * placeholder, not a bug.
 */

export type ExportKind = 'messages' | 'issues' | 'comments' | 'attachments' | 'audit_events';

export interface ExportScope {
  rooms?: string[] | null;
  projects?: string[] | null;
  issues?: string[] | null;
  actors?: string[] | null;
  from?: string | null;
  to?: string | null;
}

export interface NormalizedExportScope {
  rooms: string[];
  projects: string[];
  issues: string[];
  actors: string[];
  from: string | null;
  to: string | null;
}

export interface ScopeValidation {
  ok: boolean;
  error?: string;
  normalized?: NormalizedExportScope;
}

/** Per-selector cap: an export naming more than this many rooms/projects/
 * issues/actors is almost certainly a mistake (or a scope that should have
 * been "everything", which this feature refuses -- see the module doc),
 * and an unbounded list turns into an unbounded SQL `= any($n)` array. */
export const MAX_SELECTOR_ITEMS = 200;

/** A date range wider than this is almost certainly a typo (a four-digit
 * year swapped, or `to` a century in the future); ~30 years is generous
 * for any real eDiscovery window this product's data could ever span. */
export const MAX_DATE_RANGE_DAYS = 366 * 30;

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/** A valid ISO-parseable date/datetime string, or null for absent/invalid. */
function normalizeDate(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

export function validateScope(scope: ExportScope | null | undefined): ScopeValidation {
  if (!scope || typeof scope !== 'object') {
    return { ok: false, error: 'scope is required' };
  }

  const rooms = normalizeList(scope.rooms);
  const projects = normalizeList(scope.projects);
  const issues = normalizeList(scope.issues);
  const actors = normalizeList(scope.actors);

  if (rooms.length === 0 && projects.length === 0 && issues.length === 0 && actors.length === 0) {
    return { ok: false, error: 'scope needs at least one of rooms, projects, issues, or actors; a date range alone is not a scope' };
  }

  for (const [name, list] of [
    ['rooms', rooms], ['projects', projects], ['issues', issues], ['actors', actors],
  ] as const) {
    if (list.length > MAX_SELECTOR_ITEMS) {
      return { ok: false, error: `scope.${name} names ${list.length} items, over the ${MAX_SELECTOR_ITEMS}-item cap` };
    }
  }

  if (scope.from !== undefined && scope.from !== null && normalizeDate(scope.from) === null) {
    return { ok: false, error: 'scope.from is not a valid date' };
  }
  if (scope.to !== undefined && scope.to !== null && normalizeDate(scope.to) === null) {
    return { ok: false, error: 'scope.to is not a valid date' };
  }
  const from = normalizeDate(scope.from);
  const to = normalizeDate(scope.to);

  if (from !== null && to !== null) {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (fromMs > toMs) return { ok: false, error: 'scope.from must not be after scope.to' };
    if ((toMs - fromMs) / DAY_MS > MAX_DATE_RANGE_DAYS) {
      return { ok: false, error: `scope date range exceeds the ${MAX_DATE_RANGE_DAYS}-day cap` };
    }
  }

  return { ok: true, normalized: { rooms, projects, issues, actors, from, to } };
}

/* --------------------------------------------------------- sync vs queued */

/** Above this many estimated rows, an export is queued for the shippers
 * loop rather than run inline on the request that asked for it. */
export const DEFAULT_SYNC_ROW_CAP = 2000;

export type ExportMode = 'sync' | 'queued';

export function decideMode(estimatedRows: number, cap: number = DEFAULT_SYNC_ROW_CAP): ExportMode {
  return estimatedRows <= cap ? 'sync' : 'queued';
}

/* ------------------------------------------------------------------ audit */

/** Reserved in docs/AUDIT.md since slice 1; this is where they become real. */
export const EXPORT_ACTIONS = {
  requested: 'export.requested',
  completed: 'export.completed',
  failed: 'export.failed',
  downloaded: 'export.downloaded',
} as const;

/* -------------------------------------------------------------- manifest */

export interface ExportMember {
  /** Forward-slash path within the zip, e.g. "messages.json" or
   * "attachments/<id>-<filename>". Never a reference-only attachment: those
   * appear in attachments.json's `storage_ref`, not as a zip member. */
  path: string;
  sha256: string;
  size_bytes: number;
}

export interface ExportCounts {
  messages: number;
  issues: number;
  comments: number;
  code_links: number;
  attachments: number;
  attachments_inlined: number;
  attachments_referenced: number;
  audit_events: number;
}

export interface ExportManifestInput {
  export_id: string;
  tenant: string;
  requested_by: string | null;
  requested_at: string;
  generated_at: string;
  generator_version: string;
  scope: NormalizedExportScope;
  caver_case: string | null;
  counts: ExportCounts;
  members: ExportMember[];
  /** The chain segment's own bounds, when audit rows are in scope; null
   * when the export carries no audit_events member. */
  audit_chain?: { tenant: string; from_seq: number; to_seq: number } | null;
  /** Anchor heads covering the chain segment, `{tenant, seq, hash, at}[]`
   * (src/lib/audit-anchor.ts's shape), empty when none exist yet or no
   * audit rows are in scope. */
  anchor_heads?: Array<{ tenant: string; seq: number; hash: string; at: string }>;
}

export interface ExportManifest {
  generator: 'squareup-export';
  generator_version: string;
  export_id: string;
  tenant: string;
  requested_by: string | null;
  requested_at: string;
  generated_at: string;
  scope: NormalizedExportScope;
  caver_case: string | null;
  counts: ExportCounts;
  audit_chain: { tenant: string; from_seq: number; to_seq: number } | null;
  anchor_heads: Array<{ tenant: string; seq: number; hash: string; at: string }>;
  members: ExportMember[];
  /** Always null here; the real value is recorded outside the zip. See the
   * module doc's "THE MANIFEST" section. */
  bundle_sha256: null;
}

function sortedScope(scope: NormalizedExportScope): NormalizedExportScope {
  return {
    rooms: [...scope.rooms].sort(),
    projects: [...scope.projects].sort(),
    issues: [...scope.issues].sort(),
    actors: [...scope.actors].sort(),
    from: scope.from,
    to: scope.to,
  };
}

/**
 * Build the manifest object. Sorts `members` by `path` and each scope list
 * alphabetically so the result depends only on WHAT is in the export, never
 * on the order the caller happened to gather it in.
 */
export function buildManifest(input: ExportManifestInput): ExportManifest {
  const members = [...input.members].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const heads = [...(input.anchor_heads ?? [])].sort((a, b) => a.tenant.localeCompare(b.tenant));
  return {
    generator: 'squareup-export',
    generator_version: input.generator_version,
    export_id: input.export_id,
    tenant: input.tenant,
    requested_by: input.requested_by,
    requested_at: input.requested_at,
    generated_at: input.generated_at,
    scope: sortedScope(input.scope),
    caver_case: input.caver_case,
    counts: input.counts,
    audit_chain: input.audit_chain ?? null,
    anchor_heads: heads,
    members,
    bundle_sha256: null,
  };
}

/**
 * Canonical JSON: object keys sorted recursively, arrays keep given order.
 * Identical purpose and shape to audit-chain.ts's `canonicalJson` (not
 * imported from there -- this file has zero imports, on purpose, same as
 * that one); duplicated rather than shared so this planner's determinism
 * never depends on another module's own no-imports discipline holding.
 * `serializeManifest` below uses this so manifest.json's BYTES, not just
 * its logical content, are what scripts/export-check.mjs pins.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'boolean') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error(`export-plan: cannot canonicalize non-finite number ${String(value)}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return `{${parts.join(',')}}`;
  }
  throw new Error(`export-plan: cannot canonicalize a value of type ${t}`);
}

/** Pretty-printed, human-readable manifest.json bytes with a deterministic
 * key order (matches canonicalJson's sort, just indented): a person opening
 * the zip should be able to read this file directly, and CI pins that this
 * indentation choice does not change output determinism. */
export function serializeManifest(manifest: ExportManifest): string {
  return `${JSON.stringify(sortKeysDeep(manifest), null, 2)}\n`;
}

function sortKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  // A Date is `typeof 'object'` with no enumerable own keys, so treating it
  // as a plain object below would serialize it as `{}` -- silently, since
  // nothing throws. This module has no imports and so cannot check
  // `instanceof Date` against a DIFFERENT realm's Date (rare, but the
  // reason for the duck-typed check rather than `instanceof`): every field
  // this planner is handed ultimately comes from either a hand-built string
  // (createExport, exports.ts) or a raw database row (pg returns a JS Date
  // for a timestamptz column, not a string, whatever the TS type on that
  // field claims) -- `row.requested_at` is exactly that path. `toISOString`
  // is exactly what JSON.stringify would already do for a Date reached
  // through a plain (non-sorted) JSON.stringify call, via Date's own
  // toJSON; this keeps that behaviour rather than losing it.
  if (typeof (value as { toISOString?: unknown }).toISOString === 'function') {
    return (value as { toISOString(): string }).toISOString();
  }
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) out[k] = sortKeysDeep(obj[k]);
  return out;
}
