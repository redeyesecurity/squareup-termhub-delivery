/**
 * Evidence Retention: the pure half (#250, part of SQ-992).
 *
 * No imports, same discipline as caver-sync-plan.ts and caver-update.ts, so
 * scripts/caver-evidence-check.mjs runs it with no database and no bundler.
 * This decides WHAT a deposit into Caver's Evidence Locker looks like: the
 * status name a case must be in to mean "on legal hold", the shape of the
 * deposit body (caver-go #4323: POST /api/slam/{notables,incidents}/<id>/evidence),
 * and which path an id resolves to. The network call and the enforcement that
 * refuses the move when the deposit fails live in caver-sync.ts and model.ts.
 *
 * A case record reaches buildEvidenceBundle already resolved: comment authors
 * are handles, not actor ids, attachments carry a URL a caller already built
 * (this module has no database to build one from), and labels/assignee reflect
 * whatever the caller decided is the state worth depositing. That keeps this
 * file a pure formatter, not a second place that decides what "current" means.
 */

export const EVIDENCE_STATUS = 'Evidence Retention';

/** Case-insensitive: a status named "evidence retention" is the same status. */
export function isEvidenceStatus(name: string | null | undefined): boolean {
  return (name ?? '').trim().toLowerCase() === EVIDENCE_STATUS.toLowerCase();
}

export interface EvidenceComment {
  author: string;
  created_at: string;
  body: string;
}

export interface EvidenceAttachment {
  name: string;
  size: number;
  /** Reference only; the bundle never carries file bytes (5 MiB cap, #4323). */
  url: string;
}

export interface EvidenceCodeLink {
  provider?: string | null;
  kind?: string | null;
  url: string;
  title?: string | null;
  state?: string | null;
}

/** What buildEvidenceBundle takes: a plain, already-resolved case record. */
export interface EvidenceCaseRecord {
  key: string;
  url: string;
  title: string;
  body_markdown?: string | null;
  status: string;
  priority: string;
  labels?: readonly string[] | null;
  assignee?: string | null;
  created_at: string;
  comments?: readonly EvidenceComment[] | null;
  attachments?: readonly EvidenceAttachment[] | null;
  code_links?: readonly EvidenceCodeLink[] | null;
}

export interface EvidenceBundleFields {
  key: string;
  url: string;
  title: string;
  body_markdown: string;
  status: string;
  priority: string;
  labels: string[];
  assignee: string | null;
  created_at: string;
  comments: EvidenceComment[];
  attachments: EvidenceAttachment[];
  code_links?: EvidenceCodeLink[];
}

/** The full POST body, per caver-go #4323. */
export interface EvidenceDepositBody {
  source: 'squareup';
  case: { key: string; url: string };
  title: string;
  legal_hold: true;
  bundle: EvidenceBundleFields;
}

// Caver's cap is 5 MiB (caver-go #4323). Comments are the one field a case
// record can grow without bound, so they are the one field truncated: a single
// very long comment is clipped, and a case with more comments than fit is
// trimmed from the oldest end with a marker, rather than the deposit failing
// or the call silently exceeding the cap and 413-ing at Caver.
const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;
const MAX_COMMENT_CHARS = 4000;
const MAX_AUTHOR_CHARS = 200;
const MAX_COMMENTS = 300;
const TRUNCATED_MARKER = ' [truncated]';

function clip(value: unknown, n: number): string {
  const v = typeof value === 'string' ? value : String(value ?? '');
  return v.length > n ? `${v.slice(0, Math.max(0, n - TRUNCATED_MARKER.length))}${TRUNCATED_MARKER}` : v;
}

function byteLength(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), 'utf8');
}

/**
 * The deposit body for a case record. Deterministic key order: every call with
 * the same input produces byte-identical JSON, so a retry's Idempotency-Key
 * (evidenceCall) actually protects a replay rather than racing a reordered body.
 */
export function buildEvidenceBundle(rec: EvidenceCaseRecord): EvidenceDepositBody {
  const allComments = Array.isArray(rec.comments) ? rec.comments : [];
  const kept = allComments.length > MAX_COMMENTS ? allComments.slice(allComments.length - MAX_COMMENTS) : allComments;
  const omitted = allComments.length - kept.length;
  const comments: EvidenceComment[] = kept.map((c) => ({
    author: clip(c.author, MAX_AUTHOR_CHARS),
    created_at: c.created_at,
    body: clip(c.body, MAX_COMMENT_CHARS),
  }));
  if (omitted > 0) {
    comments.unshift({
      author: 'squareup',
      created_at: rec.created_at,
      body: `${omitted} earlier comment(s) omitted to stay under the evidence size cap${TRUNCATED_MARKER}`,
    });
  }

  const attachments: EvidenceAttachment[] = (Array.isArray(rec.attachments) ? rec.attachments : [])
    .map((a) => ({ name: a.name, size: a.size, url: a.url }));

  const codeLinks: EvidenceCodeLink[] | undefined = (Array.isArray(rec.code_links) && rec.code_links.length > 0)
    ? rec.code_links.map((l) => ({
        provider: l.provider ?? null,
        kind: l.kind ?? null,
        url: l.url,
        title: l.title ?? null,
        state: l.state ?? null,
      }))
    : undefined;

  const bundle: EvidenceBundleFields = {
    key: rec.key,
    url: rec.url,
    title: rec.title,
    body_markdown: rec.body_markdown ?? '',
    status: rec.status,
    priority: rec.priority,
    labels: Array.isArray(rec.labels) ? [...rec.labels] : [],
    assignee: rec.assignee ?? null,
    created_at: rec.created_at,
    comments,
    ...(codeLinks ? { code_links: codeLinks } : {}),
    attachments,
  };

  const body: EvidenceDepositBody = {
    source: 'squareup',
    case: { key: rec.key, url: rec.url },
    title: `${rec.key} case record`,
    legal_hold: true,
    bundle,
  };

  // Safety net beyond per-comment clipping: a case with hundreds of near-cap
  // comments could still add up past 5 MiB even after MAX_COMMENTS. Drop the
  // oldest kept comment (behind the omitted-count marker, which stays first)
  // until it fits, rather than shipping a deposit Caver would 413.
  while (byteLength(body) > MAX_BUNDLE_BYTES && bundle.comments.length > (omitted > 0 ? 1 : 0)) {
    bundle.comments.splice(omitted > 0 ? 1 : 0, 1);
  }

  return body;
}

export interface EvidenceCall {
  method: 'POST';
  path: string;
  body: Record<string, unknown>;
  idempotencyKey: string;
}

// caver-go #4323: a case's Caver id is a notable id unless it reads as an
// incident number.
const INCIDENT_ID = /^inc-\d+$/i;

/**
 * The one call a deposit turns into. `commentIdOrVersion` makes the
 * Idempotency-Key content-derived the same way caver-sync-plan.ts's transition
 * keys are: the issue's version after the write, so a retry of the same
 * SquareUP write replays on Caver's side instead of depositing twice.
 */
export function evidenceCall(
  detectionId: string,
  bundle: EvidenceDepositBody,
  commentIdOrVersion: string | number,
): EvidenceCall {
  const id = String(detectionId ?? '').trim();
  const object = INCIDENT_ID.test(id) ? 'incidents' : 'notables';
  return {
    method: 'POST',
    path: `/api/slam/${object}/${encodeURIComponent(id)}/evidence`,
    body: bundle as unknown as Record<string, unknown>,
    idempotencyKey: `sq-${bundle.case.key}-evidence-${commentIdOrVersion}`,
  };
}
