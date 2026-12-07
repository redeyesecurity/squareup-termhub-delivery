import { fail, guard, isResponse, issueContext, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// SquareUP is deliberately not a document store. The cap is the scope moat.
//
// 4 MiB, not the 5 MB the schema allows, because the cap must sit below what the
// host can DELIVER: Netlify hands a function its body base64-encoded against a
// 6 MB payload limit, so binary uploads die at the platform from ~4.3 MiB with
// an empty 413 our JSON never reaches (SQ-16; measured on prod 2026-08-29:
// 4.0 MiB arrived, 4.5 MiB was cut by the platform). At 4 MiB the encoded body
// is ~5.6 MB, under the limit with room for multipart overhead, so every
// refusal a client can provoke renders OUR message, not the host's blank one.
const MAX_BYTES = 4 * 1024 * 1024;
// Multipart framing around the file: boundary lines and part headers.
const FORM_OVERHEAD = 64 * 1024;

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  // Through issueContext, so a moved issue's old key keeps answering here (#287).
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const rows = await q(
    `select at.id, at.filename, at.content_type, at.size_bytes, at.created_at, a.handle
       from squareup.attachments at
       left join squareup.actors a on a.id = at.uploaded_by
      where at.issue_id = $1 order by at.created_at`, [issue.id]);
  // One row for the whole listing, not one per attachment: what is auditable
  // here is that this issue's attachment list was read, not a fan-out per
  // file that would make a ten-attachment case ten times noisier to verify
  // than a one-attachment one.
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'attachment.read', objectType: 'attachment', objectId: null,
    detail: { issue_key: key, count: rows.length },
  });
  return json({ attachments: rows, limit_bytes: MAX_BYTES });
}

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;

  // Refuse on the declared length BEFORE buffering the body: between our cap
  // and the platform's ceiling the request still arrives, and the friendly
  // answer should not cost a 4 MB parse to give.
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_BYTES + FORM_OVERHEAD) {
    return fail(413, 'attachment_too_large',
      'SquareUP caps attachments at 4 MiB on purpose: it is a work tracker, not a document store. Store the file elsewhere and add a code link or a URL in the description.',
      { limit_bytes: MAX_BYTES, declared_bytes: declared });
  }

  const form = await req.formData().catch(() => null);
  const file = form?.get('file');
  if (!(file instanceof File)) return fail(400, 'invalid_request', 'POST multipart/form-data with a `file` field.');
  if (file.size > MAX_BYTES) {
    return fail(413, 'attachment_too_large',
      'SquareUP caps attachments at 4 MiB on purpose: it is a work tracker, not a document store. Store the file elsewhere and add a code link or a URL in the description.',
      { limit_bytes: MAX_BYTES, size_bytes: file.size });
  }

  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);

  const buf = Buffer.from(await file.arrayBuffer());
  const row = await q1(
    `insert into squareup.attachments (issue_id, filename, content_type, size_bytes, data, uploaded_by)
     values ($1,$2,$3,$4,$5,$6) returning id, filename, content_type, size_bytes, created_at`,
    [issue.id, file.name, file.type || 'application/octet-stream', buf.length, buf, ctx.actor.id]);
  await logEvent({ issue_id: issue.id, project_id: issue.project_id, actor_id: ctx.actor.id, kind: 'issue.attached', to_value: file.name });
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'attachment.upload', objectType: 'attachment', objectId: String((row as { id: string }).id),
    detail: { issue_key: key, filename: file.name, size_bytes: buf.length },
  });
  return json({ attachment: row }, 201);
}
