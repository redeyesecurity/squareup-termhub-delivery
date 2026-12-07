import { guard, isResponse, json } from '@/lib/api';
import { listActionsForIssue } from '@/lib/pending-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** `GET /api/v1/issues/{key}/actions` (SQ-1001): every consequential action on a case. */
export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  return json({ actions: await listActionsForIssue(key) });
}
