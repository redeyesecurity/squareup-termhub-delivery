// Extensions required, not style: scripts/exports-run.mjs imports this file
// directly and Node strips rather than compiles a script's imports, so an
// extensionless specifier is a hard ERR_MODULE_NOT_FOUND at import time
// (db.ts's own comment, SQ-809; same pattern as src/lib/audit-anchor.ts and
// src/lib/retention.ts).
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { q, q1, tx } from './db.ts';
import { logger } from './logger.ts';
import { auditedTx, recordAudit, type AuditCtx } from './audit.ts';
import { caverSyncEnabled, runCaverCall, type CaverCall } from './caver-sync.ts';
import { buildZip, type ZipEntry } from './zip.ts';
import {
  buildManifest, decideMode, serializeManifest, validateScope,
  DEFAULT_SYNC_ROW_CAP, EXPORT_ACTIONS,
  type ExportCounts, type ExportManifest, type ExportManifestInput, type ExportMember,
  type ExportScope, type NormalizedExportScope,
} from './export-plan.ts';

/**
 * eDiscovery/FOIA export: the impure half (SQ-987 slice 3,
 * redeye_squareup#280). `src/lib/export-plan.ts` decides what a scope
 * means, whether a run is sync or queued, and how the manifest is shaped;
 * this module fetches the rows that match a scope from Postgres, writes
 * the zip (`src/lib/zip.ts`), deposits into Caver's Evidence Locker when a
 * case is named and Caver is configured, and writes the four `export.*`
 * audit rows slice 1 reserved for this feature.
 *
 * Bump this alongside package.json's "version" at every release: it is
 * what `manifest.json`'s `generator_version` records, and there is no
 * package.json import here (a JSON import needs an import assertion this
 * repo's strip-types scripts do not carry, and this value changing only at
 * release time makes a hand-bumped constant no less accurate than reading
 * the file).
 */
const GENERATOR_VERSION = '0.75.0';

const DEFAULT_TENANT = 'default';

/* ------------------------------------------------------------- settings */

function syncRowCap(): number {
  const raw = process.env.SQUAREUP_EXPORT_SYNC_ROW_CAP;
  const n = raw ? Number(raw) : DEFAULT_SYNC_ROW_CAP;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SYNC_ROW_CAP;
}

/** Per-attachment inline cap: an attachment at or under this size is
 * embedded in the zip; over it, only its metadata (name, size, sha256,
 * storage_key) is written, since the bytes still live in
 * squareup.attachments and this export is not meant to become a second,
 * unbounded copy of every large file ever uploaded. */
function inlineMaxBytes(): number {
  const raw = process.env.SQUAREUP_EXPORT_INLINE_MAX_BYTES;
  const n = raw ? Number(raw) : 5 * 1024 * 1024;
  return Number.isFinite(n) && n > 0 ? n : 5 * 1024 * 1024;
}

/** Total inline budget across every attachment in one export: an export
 * touching a hundred 4 MiB attachments should not try to embed 400 MiB. */
function inlineTotalMaxBytes(): number {
  const raw = process.env.SQUAREUP_EXPORT_INLINE_TOTAL_MAX_BYTES;
  const n = raw ? Number(raw) : 50 * 1024 * 1024;
  return Number.isFinite(n) && n > 0 ? n : 50 * 1024 * 1024;
}

function downloadTtlHours(): number {
  const raw = process.env.SQUAREUP_EXPORT_DOWNLOAD_TTL_HOURS;
  const n = raw ? Number(raw) : 24;
  return Number.isFinite(n) && n > 0 ? n : 24;
}

/** Off by default: a link is good for repeat downloads until it expires.
 * `SQUAREUP_EXPORT_DOWNLOAD_ONE_TIME=1` makes the first successful
 * download the last one. */
function downloadOneTime(): boolean {
  return process.env.SQUAREUP_EXPORT_DOWNLOAD_ONE_TIME === '1';
}

/** Where zip bytes land. Matches the self-host shippers' state-dir
 * convention (`SQUAREUP_SHIPPER_STATE`, default `/app/state`) so a
 * self-host compose volume that already persists shipper state persists
 * exports for free; `SQUAREUP_EXPORTS_DIR` overrides it outright. */
function exportsDir(): string {
  return process.env.SQUAREUP_EXPORTS_DIR ?? join(process.env.SQUAREUP_SHIPPER_STATE ?? '/app/state', 'exports');
}

async function writeExportFile(storageKey: string, bytes: Uint8Array): Promise<void> {
  const dir = exportsDir();
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, storageKey), bytes);
}

export async function readExportFile(storageKey: string): Promise<Buffer> {
  return readFile(join(exportsDir(), storageKey));
}

/* ----------------------------------------------------------------- misc */

function sha256Hex(bytes: Uint8Array | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[\\/]/g, '_').replace(/[\x00-\x1f]/g, '').trim();
  return cleaned.slice(0, 200) || 'file';
}

/* -------------------------------------------------------------- row types */

export interface ExportRow {
  id: string;
  tenant: string;
  requested_by: string | null;
  requested_at: string;
  scope: ExportScope;
  caver_case: string | null;
  status: 'queued' | 'running' | 'done' | 'failed';
  started_at: string | null;
  finished_at: string | null;
  counts: Partial<ExportCounts>;
  /** bigint column: node-postgres returns it as a string (same convention as
   * every other bigint this codebase exposes, e.g. audit_chain_heads.seq),
   * never a JS number -- large enough values would lose precision as one. */
  size_bytes: string | null;
  sha256: string | null;
  storage_key: string | null;
  locker_id: string | null;
  digest: string | null;
  error: string | null;
  download_expires_at: string | null;
}

// Every timestamptz column is cast to text HERE, in the query, rather than
// left for the caller to convert. node-postgres returns an un-cast
// timestamptz as a JS Date, not a string, whatever this interface's field
// types say -- caught by an integration run of a REAL export: `at` reaching
// serializeManifest's sortKeysDeep as a Date, which has no enumerable own
// keys, silently serialized manifest.json's requested_at as `{}`. Casting
// at the source makes ExportRow's field types true at runtime everywhere
// they are read, not just at the one call site that happened to get tested.
const EXPORT_COLUMNS = `id, tenant, requested_by, requested_at::text as requested_at, scope, caver_case, status,
       started_at::text as started_at, finished_at::text as finished_at, counts,
       size_bytes::text as size_bytes, sha256, storage_key,
       locker_id, digest, error, download_expires_at::text as download_expires_at`;

async function fetchExportById(id: string): Promise<ExportRow | null> {
  return q1<ExportRow>(`select ${EXPORT_COLUMNS} from squareup.exports where id = $1`, [id]);
}

export async function getExport(tenant: string, id: string): Promise<ExportRow | null> {
  return q1<ExportRow>(`select ${EXPORT_COLUMNS} from squareup.exports where id = $1 and tenant = $2`, [id, tenant]);
}

export async function listExports(tenant: string = DEFAULT_TENANT): Promise<ExportRow[]> {
  return q<ExportRow>(
    `select ${EXPORT_COLUMNS} from squareup.exports where tenant = $1 order by requested_at desc limit 200`,
    [tenant]
  );
}

/** Oldest-first: a queued export waits its turn behind whatever asked first. */
export async function listQueuedExports(limit = 5): Promise<{ id: string }[]> {
  return q<{ id: string }>(
    `select id from squareup.exports where status = 'queued' order by requested_at asc limit $1`,
    [limit]
  );
}

/* --------------------------------------------------------- scope -> ids */

interface ScopeIds {
  roomIds: string[];
  projectIds: string[];
  explicitIssueIds: string[];
  actorIds: string[];
}

async function resolveScopeIds(scope: NormalizedExportScope): Promise<ScopeIds> {
  const [rooms, projects, issues, actors] = await Promise.all([
    scope.rooms.length
      ? q<{ id: string }>(`select id from squareup.chat_rooms where lower(key) = any($1::text[])`, [scope.rooms.map((s) => s.toLowerCase())])
      : Promise.resolve([]),
    scope.projects.length
      ? q<{ id: string }>(`select id from squareup.projects where upper(key) = any($1::text[])`, [scope.projects.map((s) => s.toUpperCase())])
      : Promise.resolve([]),
    scope.issues.length
      ? q<{ id: string }>(`select id from squareup.issues where upper(key) = any($1::text[])`, [scope.issues.map((s) => s.toUpperCase())])
      : Promise.resolve([]),
    scope.actors.length
      ? q<{ id: string }>(`select id from squareup.actors where lower(handle) = any($1::text[])`, [scope.actors.map((s) => s.toLowerCase())])
      : Promise.resolve([]),
  ]);
  return {
    roomIds: rooms.map((r) => r.id),
    projectIds: projects.map((p) => p.id),
    explicitIssueIds: issues.map((i) => i.id),
    actorIds: actors.map((a) => a.id),
  };
}

/**
 * Estimated total rows for the sync/queued decision: issues in scope, plus
 * messages/comments/attachments matching the SAME scope. One round trip
 * (a single query with subqueries), since this runs before anything else
 * and should not itself be the reason a request is slow.
 */
async function estimateRows(ids: ScopeIds, scope: NormalizedExportScope): Promise<number> {
  const row = await q1<{ issues: string; messages: string; comments: string; attachments: string }>(
    `with scoped_issues as (
       select id from squareup.issues
        where (project_id = any($1::uuid[]) or id = any($2::uuid[])
               or assignee_id = any($3::uuid[]) or reporter_id = any($3::uuid[]) or claim_actor_id = any($3::uuid[]))
          and ($4::timestamptz is null or created_at >= $4)
          and ($5::timestamptz is null or created_at < $5)
     )
     select
       (select count(*) from scoped_issues) as issues,
       (select count(*) from squareup.chat_messages m
          where (m.room_id = any($6::uuid[]) or m.issue_id in (select id from scoped_issues) or m.author_id = any($3::uuid[]))
            and ($4::timestamptz is null or m.created_at >= $4) and ($5::timestamptz is null or m.created_at < $5)) as messages,
       (select count(*) from squareup.comments c
          where (c.issue_id in (select id from scoped_issues) or c.author_id = any($3::uuid[]))
            and ($4::timestamptz is null or c.created_at >= $4) and ($5::timestamptz is null or c.created_at < $5)) as comments,
       (select count(*) from squareup.attachments at
          where (at.issue_id in (select id from scoped_issues) or at.uploaded_by = any($3::uuid[]))
            and ($4::timestamptz is null or at.created_at >= $4) and ($5::timestamptz is null or at.created_at < $5)) as attachments`,
    [ids.projectIds, ids.explicitIssueIds, ids.actorIds, scope.from, scope.to, ids.roomIds]
  );
  if (!row) return 0;
  return Number(row.issues) + Number(row.messages) + Number(row.comments) + Number(row.attachments);
}

/* --------------------------------------------------------------- gather */

interface IssueRow {
  id: string; key: string; type: string; title: string; body_markdown: string; status: string;
  priority: string; resolution: string | null; story_points: string | null; estimate_hours: string | null;
  project_key: string; reporter_handle: string | null; assignee_handle: string | null;
  created_at: string; updated_at: string; resolved_at: string | null;
}

async function inScopeIssues(ids: ScopeIds, scope: NormalizedExportScope): Promise<IssueRow[]> {
  return q<IssueRow>(
    `select i.id, i.key, i.type, i.title, i.body_markdown, s.name as status, i.priority,
            i.resolution, i.story_points, i.estimate_hours, p.key as project_key,
            rep.handle as reporter_handle, asg.handle as assignee_handle,
            i.created_at, i.updated_at, i.resolved_at
       from squareup.issues i
       join squareup.projects p on p.id = i.project_id
       join squareup.statuses s on s.id = i.status_id
       left join squareup.actors rep on rep.id = i.reporter_id
       left join squareup.actors asg on asg.id = i.assignee_id
      where (i.project_id = any($1::uuid[]) or i.id = any($2::uuid[])
             or i.assignee_id = any($3::uuid[]) or i.reporter_id = any($3::uuid[]) or i.claim_actor_id = any($3::uuid[]))
        and ($4::timestamptz is null or i.created_at >= $4)
        and ($5::timestamptz is null or i.created_at < $5)
      order by i.key`,
    [ids.projectIds, ids.explicitIssueIds, ids.actorIds, scope.from, scope.to]
  );
}

interface MessageRow {
  id: string; room_key: string; author_handle: string | null; author_display_name: string | null;
  author_kind: string | null; body_markdown: string; issue_key: string | null; mentions: string[]; created_at: string;
}

async function inScopeMessages(ids: ScopeIds, issueIds: string[], scope: NormalizedExportScope): Promise<MessageRow[]> {
  return q<MessageRow>(
    `select m.id::text as id, r.key as room_key,
            coalesce(a.handle, m.author_label) as author_handle,
            coalesce(a.display_name, m.author_label) as author_display_name,
            a.kind as author_kind, m.body_markdown, i.key as issue_key, m.mentions, m.created_at
       from squareup.chat_messages m
       join squareup.chat_rooms r on r.id = m.room_id
       left join squareup.actors a on a.id = m.author_id
       left join squareup.issues i on i.id = m.issue_id
      where (m.room_id = any($1::uuid[]) or m.issue_id = any($2::uuid[]) or m.author_id = any($3::uuid[]))
        and ($4::timestamptz is null or m.created_at >= $4)
        and ($5::timestamptz is null or m.created_at < $5)
      order by m.id`,
    [ids.roomIds, issueIds, ids.actorIds, scope.from, scope.to]
  );
}

interface CommentRow {
  id: string; issue_key: string; author_handle: string; body_markdown: string; created_at: string; updated_at: string;
}

async function inScopeComments(issueIds: string[], actorIds: string[], scope: NormalizedExportScope): Promise<CommentRow[]> {
  return q<CommentRow>(
    `select c.id, i.key as issue_key, a.handle as author_handle, c.body_markdown, c.created_at, c.updated_at
       from squareup.comments c
       join squareup.issues i on i.id = c.issue_id
       join squareup.actors a on a.id = c.author_id
      where (c.issue_id = any($1::uuid[]) or c.author_id = any($2::uuid[]))
        and ($3::timestamptz is null or c.created_at >= $3)
        and ($4::timestamptz is null or c.created_at < $4)
      order by i.key, c.created_at`,
    [issueIds, actorIds, scope.from, scope.to]
  );
}

interface CodeLinkRow {
  id: string; issue_key: string; url: string; kind: string; provider: string;
  external_ref: string | null; title: string | null; state: string; created_at: string;
}

async function inScopeCodeLinks(issueIds: string[]): Promise<CodeLinkRow[]> {
  return q<CodeLinkRow>(
    `select cl.id, i.key as issue_key, cl.url, cl.kind, cl.provider, cl.external_ref, cl.title, cl.state, cl.created_at
       from squareup.code_links cl
       join squareup.issues i on i.id = cl.issue_id
      where cl.issue_id = any($1::uuid[])
      order by i.key, cl.created_at`,
    [issueIds]
  );
}

interface AttachmentRow {
  id: string; issue_key: string; filename: string; content_type: string; size_bytes: string;
  data: Buffer; uploaded_by_handle: string | null; created_at: string;
}

async function inScopeAttachments(issueIds: string[], actorIds: string[], scope: NormalizedExportScope): Promise<AttachmentRow[]> {
  return q<AttachmentRow>(
    `select at.id, i.key as issue_key, at.filename, at.content_type, at.size_bytes, at.data,
            a.handle as uploaded_by_handle, at.created_at
       from squareup.attachments at
       join squareup.issues i on i.id = at.issue_id
       left join squareup.actors a on a.id = at.uploaded_by
      where (at.issue_id = any($1::uuid[]) or at.uploaded_by = any($2::uuid[]))
        and ($3::timestamptz is null or at.created_at >= $3)
        and ($4::timestamptz is null or at.created_at < $4)
      order by i.key, at.created_at`,
    [issueIds, actorIds, scope.from, scope.to]
  );
}

interface AuditSegmentRow {
  seq: string; at: string; actor_id: string | null; actor_handle: string | null; actor_kind: string | null;
  action: string; object_type: string | null; object_id: string | null; project_key: string | null;
  room_key: string | null; request_id: string | null; detail: unknown; prev_hash: string | null; hash: string;
}

interface AuditSegment {
  rows: AuditSegmentRow[];
  fromSeq: number | null;
  toSeq: number | null;
  head: { tenant: string; seq: number; hash: string; at: string } | null;
}

const AUDIT_SEGMENT_COLUMNS = `seq, at, actor_id, actor_handle, actor_kind, action, object_type, object_id,
       project_key, room_key, request_id, detail, prev_hash, hash`;

/**
 * Audit rows in scope, widened to the CONTIGUOUS chain segment between the
 * lowest and highest matched `seq`: a hash chain's `prev_hash` links are
 * only checkable across a run with no gap, so exporting only the scattered
 * rows that individually matched the scope would leave nothing an examiner
 * could actually verify. The tenant's current anchor head is attached
 * alongside it so the segment can be checked against Caver's Evidence
 * Locker, not just Postgres.
 */
async function gatherAuditSegment(tenant: string, ids: ScopeIds, scope: NormalizedExportScope): Promise<AuditSegment> {
  const matched = await q<AuditSegmentRow>(
    `select ${AUDIT_SEGMENT_COLUMNS}
       from squareup.audit_events
      where tenant = $1
        and (
          (room_key is not null and lower(room_key) = any($2::text[])) or
          (project_key is not null and upper(project_key) = any($3::text[])) or
          (actor_id is not null and actor_id = any($4::uuid[])) or
          (object_type = 'issue' and object_id is not null and upper(object_id) = any($5::text[]))
        )
        and ($6::timestamptz is null or at >= $6)
        and ($7::timestamptz is null or at < $7)
      order by seq asc`,
    [tenant, scope.rooms.map((r) => r.toLowerCase()), scope.projects.map((p) => p.toUpperCase()),
     ids.actorIds, scope.issues.map((i) => i.toUpperCase()), scope.from, scope.to]
  );
  if (matched.length === 0) return { rows: [], fromSeq: null, toSeq: null, head: null };

  const fromSeq = Number(matched[0].seq);
  const toSeq = Number(matched[matched.length - 1].seq);
  const segment = await q<AuditSegmentRow>(
    `select ${AUDIT_SEGMENT_COLUMNS} from squareup.audit_events where tenant = $1 and seq between $2 and $3 order by seq asc`,
    [tenant, fromSeq, toSeq]
  );
  const headRow = await q1<{ tenant: string; seq: string; hash: string; at: string }>(
    `select tenant, seq, hash, at::text as at from squareup.audit_chain_heads where tenant = $1 and at is not null`,
    [tenant]
  );
  const head = headRow ? { tenant: headRow.tenant, seq: Number(headRow.seq), hash: headRow.hash, at: headRow.at } : null;
  return { rows: segment, fromSeq, toSeq, head };
}

function stripAuditRow(r: AuditSegmentRow) {
  return {
    seq: Number(r.seq), at: r.at, actor_id: r.actor_id, actor_handle: r.actor_handle, actor_kind: r.actor_kind,
    action: r.action, object_type: r.object_type, object_id: r.object_id, project_key: r.project_key,
    room_key: r.room_key, request_id: r.request_id, detail: r.detail, prev_hash: r.prev_hash, hash: r.hash,
  };
}

async function requesterHandle(actorId: string | null): Promise<string | null> {
  if (!actorId) return null;
  const row = await q1<{ handle: string }>(`select handle from squareup.actors where id = $1`, [actorId]);
  return row?.handle ?? null;
}

/* ---------------------------------------------------------------- caver */

const EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;

function parseCaverCase(raw: string): { kind: 'notables' | 'incidents'; id: string } | null {
  const v = raw.trim();
  const i = v.indexOf(':');
  if (i < 0) return null;
  const type = v.slice(0, i).trim().toLowerCase();
  const id = v.slice(i + 1).trim();
  if (!id) return null;
  if (type === 'incident' || type === 'incidents') return { kind: 'incidents', id };
  if (type === 'notable' || type === 'notables') return { kind: 'notables', id };
  return null;
}

/**
 * Deposit the export into Caver's Evidence Locker. The bundle itself rides
 * along (base64) only while the WHOLE deposit body stays under Caver's 5
 * MiB cap (caver-go #4323, the same cap caver-evidence.ts enforces for a
 * case bundle); over it, the deposit carries the manifest plus a storage
 * reference instead, never a half-written bundle.
 */
async function depositExport(
  exportId: string, tenant: string, caverCase: string, manifest: ExportManifest,
  sha256: string, sizeBytes: number, storageKey: string, zipBytes: Uint8Array
): Promise<{ locker_id: string; digest: string }> {
  const target = parseCaverCase(caverCase);
  if (!target) throw new Error(`caver_case "${caverCase}" is not "incident:<id>" or "notable:<id>"`);

  const base = (process.env.SQUAREUP_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const bundleCore = { kind: 'export_bundle', export_id: exportId, tenant, manifest, sha256, size_bytes: sizeBytes, storage_key: storageKey };
  const bundleWithBytes = { ...bundleCore, bundle_base64: Buffer.from(zipBytes).toString('base64') };

  const caseObj = { key: `export:${exportId}`, ...(base ? { url: `${base}/settings/exports` } : {}) };
  const title = `SquareUP export ${exportId}`;

  const withBytesBody = { source: 'squareup', case: caseObj, title, legal_hold: true, bundle: bundleWithBytes };
  const fits = Buffer.byteLength(JSON.stringify(withBytesBody), 'utf8') <= EVIDENCE_MAX_BYTES;
  const body = fits ? withBytesBody : { source: 'squareup', case: caseObj, title, legal_hold: true, bundle: bundleCore };

  const call: CaverCall = {
    method: 'POST',
    path: `/api/slam/${target.kind}/${encodeURIComponent(target.id)}/evidence`,
    body,
    // Deterministic and content-independent: a retry of the SAME export id
    // replays rather than deposits twice, and an export is written once
    // (runExport guards against re-running a 'done' row), so the id alone
    // is a safe idempotency key here, unlike the anchor's seq-based one.
    idempotencyKey: `sq-export-${exportId}`,
  };
  const res = await runCaverCall(call);
  if (res.status < 200 || res.status >= 300) throw new Error(`caver responded ${res.status}`);
  const b = res.body as { locker_id?: unknown; digest?: unknown } | null;
  if (!b || typeof b.locker_id !== 'string' || typeof b.digest !== 'string') {
    throw new Error('caver evidence response missing locker_id/digest');
  }
  return { locker_id: b.locker_id, digest: b.digest };
}

/* ---------------------------------------------------------------- write */

export interface CreateExportInput {
  scope: ExportScope;
  caver_case?: string | null;
}

/**
 * Validate, estimate, insert the row, write `export.requested`, and either
 * run the export inline (small enough) or leave it `queued` for
 * `scripts/exports-run.mjs`. Throws on an invalid scope, BEFORE anything is
 * written, so a bad request never creates a row at all.
 */
export async function createExport(
  ctx: AuditCtx, actorId: string | null, tenant: string, input: CreateExportInput
): Promise<ExportRow> {
  const validation = validateScope(input.scope);
  if (!validation.ok || !validation.normalized) {
    throw new Error(validation.error ?? 'invalid scope');
  }
  const caverCase = input.caver_case?.trim() || null;
  if (caverCase && !parseCaverCase(caverCase)) {
    throw new Error(`caver_case "${caverCase}" is not "incident:<id>" or "notable:<id>"`);
  }

  const ids = await resolveScopeIds(validation.normalized);
  const estimated = await estimateRows(ids, validation.normalized);
  const mode = decideMode(estimated, syncRowCap());

  // Fail-closed (#466): the export row and its `export.requested` row commit
  // together, or the request is refused (AuditUnavailableError, 503
  // `audit_unavailable`) before anything is gathered. An export takes data
  // out of the system; one with no record of who asked is the thing this
  // trail exists to prevent.
  const row = await auditedTx({ ...ctx, tenant }, async (c) => {
    const r = (await c.q1(
      `insert into squareup.exports (tenant, requested_by, scope, caver_case, status)
       values ($1,$2,$3::jsonb,$4,'queued')
       returning ${EXPORT_COLUMNS}`,
      [tenant, actorId, JSON.stringify(input.scope), caverCase]
    )) as ExportRow | null;
    if (!r) throw new Error('export insert returned no row');
    return {
      value: r,
      audit: {
        action: EXPORT_ACTIONS.requested,
        objectType: 'export',
        objectId: r.id,
        detail: { tenant, scope: input.scope, caver_case: caverCase, mode, estimated_rows: estimated },
      },
    };
  });

  if (mode === 'sync') return runExport(row.id);
  return row;
}

/**
 * Run one export end to end: gather, zip, store, deposit (if configured),
 * record. Idempotent against a row already `done` or `running` (never
 * re-runs one), so calling it twice for the same id (a sync request and a
 * queued pass racing, or a retried script) is safe. Never throws: a
 * failure is recorded on the row (`status: 'failed'`, `error`) and
 * returned, not thrown, so both the sync API path and the queued script
 * path handle success and failure the same way.
 */
export async function runExport(id: string): Promise<ExportRow> {
  const row = await fetchExportById(id);
  if (!row) throw new Error(`export ${id} not found`);
  if (row.status === 'done' || row.status === 'running') return row;

  await q(`update squareup.exports set status = 'running', started_at = now() where id = $1`, [id]);

  // System actor for THIS function's own export.completed/export.failed
  // rows. The real requester's identity is already on the export.requested
  // row createExport wrote; by the time a queued export actually runs
  // (possibly from scripts/exports-run.mjs, with no HTTP request at all)
  // there is no live request to attribute completion to, same reasoning as
  // scripts/retention-purge.mjs's 'retention-purge-cron' actor.
  const ctx: AuditCtx = { actor: { id: null, handle: 'export-runner', kind: 'agent' }, tenant: row.tenant };

  try {
    const validation = validateScope(row.scope);
    if (!validation.ok || !validation.normalized) throw new Error(validation.error ?? 'invalid scope');
    const scope = validation.normalized;
    const ids = await resolveScopeIds(scope);

    const issues = await inScopeIssues(ids, scope);
    const issueIds = issues.map((i) => i.id);
    const [messages, comments, codeLinks, attachments, auditSegment, requestedByHandle] = await Promise.all([
      inScopeMessages(ids, issueIds, scope),
      inScopeComments(issueIds, ids.actorIds, scope),
      inScopeCodeLinks(issueIds),
      inScopeAttachments(issueIds, ids.actorIds, scope),
      gatherAuditSegment(row.tenant, ids, scope),
      requesterHandle(row.requested_by),
    ]);

    const zipEntries: ZipEntry[] = [];
    const manifestMembers: ExportMember[] = [];
    const addMember = (path: string, bytes: Uint8Array) => {
      zipEntries.push({ path, data: bytes });
      manifestMembers.push({ path, sha256: sha256Hex(bytes), size_bytes: bytes.length });
    };

    addMember('messages.json', jsonBytes(messages.map((m) => ({
      id: m.id, room_key: m.room_key, author_handle: m.author_handle, author_display_name: m.author_display_name,
      author_kind: m.author_kind, body_markdown: m.body_markdown, issue_key: m.issue_key, mentions: m.mentions,
      created_at: m.created_at,
    }))));

    const issuesOut = issues.map((iss) => ({
      key: iss.key, project_key: iss.project_key, type: iss.type, title: iss.title, body_markdown: iss.body_markdown,
      status: iss.status, priority: iss.priority, resolution: iss.resolution,
      story_points: iss.story_points !== null ? Number(iss.story_points) : null,
      estimate_hours: iss.estimate_hours !== null ? Number(iss.estimate_hours) : null,
      reporter_handle: iss.reporter_handle, assignee_handle: iss.assignee_handle,
      created_at: iss.created_at, updated_at: iss.updated_at, resolved_at: iss.resolved_at,
      comments: comments.filter((c) => c.issue_key === iss.key).map((c) => ({
        author_handle: c.author_handle, body_markdown: c.body_markdown, created_at: c.created_at, updated_at: c.updated_at,
      })),
      code_links: codeLinks.filter((c) => c.issue_key === iss.key).map((c) => ({
        url: c.url, kind: c.kind, provider: c.provider, external_ref: c.external_ref, title: c.title,
        state: c.state, created_at: c.created_at,
      })),
    }));
    addMember('issues.json', jsonBytes(issuesOut));

    let inlineBudget = inlineTotalMaxBytes();
    const inlineCap = inlineMaxBytes();
    let inlinedCount = 0;
    let referencedCount = 0;
    const attachmentsOut: unknown[] = [];
    for (const a of attachments) {
      const size = Number(a.size_bytes);
      const digest = sha256Hex(a.data);
      const canInline = size <= inlineCap && size <= inlineBudget;
      if (canInline) {
        const path = `attachments/${a.id}-${sanitizeFilename(a.filename)}`;
        zipEntries.push({ path, data: a.data });
        manifestMembers.push({ path, sha256: digest, size_bytes: size });
        inlineBudget -= size;
        inlinedCount++;
        attachmentsOut.push({
          id: a.id, issue_key: a.issue_key, name: a.filename, content_type: a.content_type, size, sha256: digest,
          uploaded_by: a.uploaded_by_handle, created_at: a.created_at, inlined: true, path,
        });
      } else {
        referencedCount++;
        attachmentsOut.push({
          id: a.id, issue_key: a.issue_key, name: a.filename, content_type: a.content_type, size, sha256: digest,
          uploaded_by: a.uploaded_by_handle, created_at: a.created_at, inlined: false,
          // The bytes stay in squareup.attachments; there is no public
          // download-by-id route for a single attachment today (only the
          // per-issue listing route exists), so this names where the
          // bytes live in THIS deployment's own database rather than a
          // URL that would 404. An operator with database access resolves
          // it directly; see docs/AUDIT.md.
          storage_key: `squareup.attachments/${a.id}`,
        });
      }
    }
    addMember('attachments.json', jsonBytes(attachmentsOut));

    let auditChainMeta: { tenant: string; from_seq: number; to_seq: number } | null = null;
    let anchorHeads: Array<{ tenant: string; seq: number; hash: string; at: string }> = [];
    if (auditSegment.rows.length > 0) {
      addMember('audit_events.json', jsonBytes(auditSegment.rows.map(stripAuditRow)));
      auditChainMeta = { tenant: row.tenant, from_seq: auditSegment.fromSeq as number, to_seq: auditSegment.toSeq as number };
      if (auditSegment.head) anchorHeads = [auditSegment.head];
    }

    const counts: ExportCounts = {
      messages: messages.length,
      issues: issues.length,
      comments: comments.length,
      code_links: codeLinks.length,
      attachments: attachments.length,
      attachments_inlined: inlinedCount,
      attachments_referenced: referencedCount,
      audit_events: auditSegment.rows.length,
    };

    const manifestInput: ExportManifestInput = {
      export_id: row.id,
      tenant: row.tenant,
      requested_by: requestedByHandle,
      // Postgres's own ::text cast of a timestamptz is "YYYY-MM-DD
      // HH:MM:SS.ffffff+00", not ISO 8601 (a space, not "T"; microseconds,
      // not milliseconds); reformatted here so every manifest timestamp
      // (this and generated_at, already produced by `new Date().toISOString()`)
      // is the same shape.
      requested_at: new Date(row.requested_at).toISOString(),
      generated_at: new Date().toISOString(),
      generator_version: GENERATOR_VERSION,
      scope,
      caver_case: row.caver_case,
      counts,
      members: manifestMembers,
      audit_chain: auditChainMeta,
      anchor_heads: anchorHeads,
    };
    const manifest = buildManifest(manifestInput);
    // manifest.json is NOT one of its own members (a member listing its own
    // sha256 is circular), so it is appended straight to the zip entries,
    // never through addMember.
    zipEntries.push({ path: 'manifest.json', data: new TextEncoder().encode(serializeManifest(manifest)) });

    const zipBytes = buildZip(zipEntries);
    const bundleSha256 = sha256Hex(zipBytes);
    const storageKey = `${row.id}.zip`;
    await writeExportFile(storageKey, zipBytes);

    let lockerId: string | null = null;
    let digest: string | null = null;
    if (row.caver_case && caverSyncEnabled()) {
      try {
        const deposit = await depositExport(row.id, row.tenant, row.caver_case, manifest, bundleSha256, zipBytes.length, storageKey, zipBytes);
        lockerId = deposit.locker_id;
        digest = deposit.digest;
      } catch (err) {
        // Not fatal to the export: the bundle exists and is downloadable
        // even when the Caver deposit failed. Logged, not swallowed.
        logger.error('export.deposit_failed', `export ${row.id} deposit failed: ${(err as Error).message}`, { export_id: row.id });
      }
    } else if (row.caver_case && !caverSyncEnabled()) {
      logger.info('export.deposit_not_configured', `export ${row.id} named caver_case ${row.caver_case} but Caver sync is not configured; recorded locally only`, { export_id: row.id });
    }

    const updated = await q1<ExportRow>(
      `update squareup.exports
          set status = 'done', finished_at = now(), counts = $2::jsonb, size_bytes = $3,
              sha256 = $4, storage_key = $5, locker_id = $6, digest = $7
        where id = $1
        returning ${EXPORT_COLUMNS}`,
      [row.id, JSON.stringify(counts), zipBytes.length, bundleSha256, storageKey, lockerId, digest]
    );
    if (!updated) throw new Error('export update returned no row');

    await recordAudit(ctx, {
      action: EXPORT_ACTIONS.completed,
      objectType: 'export',
      objectId: row.id,
      detail: { tenant: row.tenant, counts, size_bytes: zipBytes.length, sha256: bundleSha256, locker_id: lockerId, deposited: Boolean(lockerId) },
    });

    return updated;
  } catch (err) {
    const message = (err as Error).message;
    logger.error('export.run_failed', `export ${id} failed: ${message}`, { export_id: id });
    const failed = await q1<ExportRow>(
      `update squareup.exports set status = 'failed', finished_at = now(), error = $2 where id = $1 returning ${EXPORT_COLUMNS}`,
      [id, message]
    );
    await recordAudit(ctx, {
      action: EXPORT_ACTIONS.failed,
      objectType: 'export',
      objectId: id,
      detail: { tenant: row.tenant, error: message },
    });
    return failed ?? { ...row, status: 'failed', error: message, finished_at: new Date().toISOString() };
  }
}

/* ------------------------------------------------------------ downloads */

export interface DownloadRow {
  id: string;
  export_id: string;
  token_hash: string;
  expires_at: string;
  downloaded_at: string | null;
  downloaded_by: string | null;
}

/** Mints a bearer token for `GET /api/v1/exports/download`. Only stores its
 * sha256 (`token_hash`), same convention as `api_keys.key_hash`
 * (src/lib/auth.ts hashApiKey): the raw token is returned once, here, and
 * never persisted. Returns null for an export that is not `done`. */
export async function mintDownloadLink(
  tenant: string, exportId: string, ttlHours?: number
): Promise<{ token: string; expires_at: string } | null> {
  const exp = await getExport(tenant, exportId);
  if (!exp || exp.status !== 'done') return null;

  const ttl = ttlHours && ttlHours > 0 ? ttlHours : downloadTtlHours();
  const token = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(Buffer.from(token, 'utf8'));
  const expiresAt = new Date(Date.now() + ttl * 60 * 60 * 1000).toISOString();

  await tx(async (c) => {
    await c.q(`insert into squareup.export_downloads (export_id, token_hash, expires_at) values ($1,$2,$3)`, [exportId, tokenHash, expiresAt]);
    await c.q(`update squareup.exports set download_expires_at = $2 where id = $1`, [exportId, expiresAt]);
  });

  return { token, expires_at: expiresAt };
}

/** Resolves a bearer token to its download row and export row, or null for
 * unknown, expired, or (when one-time downloads are configured) already
 * used -- no distinction between those in the return value, same as
 * share.ts's resolveShare: a probe should learn nothing from the reason. */
export async function resolveDownloadToken(token: string): Promise<{ download: DownloadRow; exportRow: ExportRow } | null> {
  if (!token || token.length < 20) return null;
  const tokenHash = sha256Hex(Buffer.from(token, 'utf8'));
  const download = await q1<DownloadRow>(
    `select id, export_id, token_hash, expires_at, downloaded_at, downloaded_by from squareup.export_downloads where token_hash = $1`,
    [tokenHash]
  );
  if (!download) return null;
  if (new Date(download.expires_at).getTime() <= Date.now()) return null;
  if (downloadOneTime() && download.downloaded_at) return null;
  const exportRow = await fetchExportById(download.export_id);
  if (!exportRow || exportRow.status !== 'done' || !exportRow.storage_key) return null;
  return { download, exportRow };
}

/** Records a successful download: `export.downloaded` on the CHAIN
 * (`ctx.tenant`), and `downloaded_at`/`downloaded_by` on the link itself
 * (best-effort actor id when the request carried a session; a signed
 * download link is also usable by whoever holds it with no session at
 * all, same as a chat share link). */
export async function recordDownload(ctx: AuditCtx, download: DownloadRow, exportId: string, actorId: string | null): Promise<void> {
  // Fail-closed (#466): called BEFORE the bytes are sent, and the link's
  // `downloaded_at` and the `export.downloaded` row commit together. When the
  // row cannot be written this throws AuditUnavailableError and the route
  // answers 503 without the bundle, and a one-time link is not used up.
  await auditedTx(ctx, async (c) => {
    await c.q(`update squareup.export_downloads set downloaded_at = now(), downloaded_by = $2 where id = $1`, [download.id, actorId]);
    return {
      value: undefined,
      audit: {
        action: EXPORT_ACTIONS.downloaded,
        objectType: 'export',
        objectId: exportId,
        detail: { tenant: ctx.tenant ?? DEFAULT_TENANT, download_id: download.id },
      },
    };
  });
}
