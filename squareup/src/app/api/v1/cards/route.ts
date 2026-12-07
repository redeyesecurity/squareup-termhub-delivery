import { guard, isResponse, json } from '@/lib/api';
import { listCards, listUncardedAgents } from '@/lib/agent-cards';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `GET /api/v1/cards` (SQ-1514)
 *
 * Every card, and every active agent without one, in the same answer.
 *
 * The second list is the point. A view that showed only the cards would report
 * a fleet in which every agent is qualified, because the unqualified ones are
 * not rows. That is the shape of under-reporting this repo keeps finding (an
 * empty-log worker read as capacity, a sprint with no issues read as 0 percent
 * complete), and here it would mean an assurance page whose headline number
 * improves when an agent is NOT carded.
 */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const [cards, uncarded] = await Promise.all([listCards(), listUncardedAgents()]);
  return json({
    cards,
    uncarded,
    counts: {
      carded: cards.length,
      current: cards.filter((c) => c.state === 'current').length,
      expired: cards.filter((c) => c.state === 'expired').length,
      revoked: cards.filter((c) => c.state === 'revoked').length,
      needs_renewal: cards.filter((c) => c.needs_renewal && c.state === 'current').length,
      uncarded: uncarded.length,
    },
  });
}
