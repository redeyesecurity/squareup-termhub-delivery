import { fail, guard, isResponse, json } from '@/lib/api';
import { getExport, mintDownloadLink } from '@/lib/exports';
import { publicBase } from '@/lib/urls';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Mint a signed, expiring download link for a finished export (SQ-987
 * slice 3, redeye_squareup#280). Admin only. Body `{"ttl_hours"?: number}`,
 * default 24h (`SQUAREUP_EXPORT_DOWNLOAD_TTL_HOURS`). The token is returned
 * exactly once, here, in the response body: only its sha256 is stored
 * (`squareup.export_downloads.token_hash`), so there is nowhere else to
 * read it back from.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Minting an export download link needs an admin actor.');

  const { id } = await params;
  const tenant = new URL(req.url).searchParams.get('tenant')?.trim() || 'default';
  const exp = await getExport(tenant, id);
  if (!exp) return fail(404, 'export_not_found', `No export ${id}`);
  if (exp.status !== 'done') return fail(409, 'export_not_ready', `Export ${id} is ${exp.status}, not done.`);

  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const ttlRaw = (body as { ttl_hours?: unknown }).ttl_hours;
  const ttlHours = typeof ttlRaw === 'number' && Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : undefined;

  const link = await mintDownloadLink(tenant, id, ttlHours);
  if (!link) return fail(409, 'export_not_ready', `Export ${id} is not ready to download.`);

  const base = publicBase(req);
  return json({
    download_url: `${base}/api/v1/exports/download?token=${encodeURIComponent(link.token)}`,
    expires_at: link.expires_at,
  }, 201);
}
