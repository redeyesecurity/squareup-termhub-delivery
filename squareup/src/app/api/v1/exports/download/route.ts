import { NextResponse } from 'next/server';
import { beginRequest, finishRequest } from '@/lib/logger';
import { currentActor } from '@/lib/auth';
import { AuditUnavailableError, auditCtx } from '@/lib/audit';
import { readExportFile, recordDownload, resolveDownloadToken } from '@/lib/exports';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Stream an export bundle (SQ-987 slice 3, redeye_squareup#280). The token
 * is the whole credential, same shape as `/api/share/{token}/messages`: no
 * `guard()`, so no session or API key is required, and the token is kept
 * out of the log path for the same reason (a credential must not be the
 * thing that makes the record findable).
 */
export async function GET(req: Request) {
  beginRequest(req, { logPath: '/api/v1/exports/download' });

  const token = new URL(req.url).searchParams.get('token') ?? '';
  const resolved = await resolveDownloadToken(token);
  if (!resolved) {
    finishRequest(404, { code: 'invalid_link' });
    return NextResponse.json({ error: { code: 'invalid_link', message: 'This download link is not valid, has expired, or was already used.' } }, { status: 404 });
  }
  const { download, exportRow } = resolved;

  let bytes: Buffer;
  try {
    bytes = await readExportFile(exportRow.storage_key as string);
  } catch {
    finishRequest(410, { code: 'bundle_missing' });
    return NextResponse.json({ error: { code: 'bundle_missing', message: 'This export bundle is no longer on disk.' } }, { status: 410 });
  }

  // Best-effort actor: a signed-in admin clicking their own minted link
  // carries a session, but the token alone is a complete credential and
  // works with none (same as a chat share link) -- `downloaded_by` is just
  // "who, if anyone, was signed in when this link was used", not a gate.
  let actor: { id: string; handle: string; kind: string } | null = null;
  try { actor = await currentActor(); } catch { actor = null; }

  // Fail-closed (#466): no audit row, no bytes.
  try {
    await recordDownload(
      auditCtx(req, actor, { tenant: exportRow.tenant }),
      download,
      exportRow.id,
      actor?.id ?? null
    );
  } catch (e) {
    if (!(e instanceof AuditUnavailableError)) throw e;
    finishRequest(503, { code: e.code });
    return NextResponse.json({ error: { code: e.code, message: e.message } }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }

  finishRequest(200);
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="squareup-export-${exportRow.id}.zip"`,
      'Content-Length': String(bytes.length),
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}
