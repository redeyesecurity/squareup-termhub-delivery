import { guard, isResponse, json } from '@/lib/api';
import { parseWindow, teamReport } from '@/lib/team';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `GET /api/v1/team?window=7d` (24h | 7d | 30d | all)
 *
 * Effort and outcomes per actor, grouped by the responsible human: the same
 * numbers `/team` renders, for an agent or a loop that wants to read them.
 * Reach applies to the counts, not just the list (#47).
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const window = parseWindow(new URL(req.url).searchParams.get('window'));
  return json(await teamReport(ctx.scope, window));
}
