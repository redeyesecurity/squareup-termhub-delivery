import { githubAdapter } from '@/lib/webhook-adapters';
import { handleWebhook } from '@/lib/webhook-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * One receiver, one adapter per provider. The downstream that this shares with
 * /api/v1/webhooks/forgejo is src/lib/webhook-receiver.ts: resolve a code link,
 * apply the state change, record why. That is where VCS-agnostic pays, and it
 * only pays while both routes stay this thin.
 */
export async function POST(req: Request) {
  return handleWebhook(githubAdapter, req);
}
