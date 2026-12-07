import { forgejoAdapter } from '@/lib/webhook-adapters';
import { handleWebhook } from '@/lib/webhook-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The second adapter (SQ-10), written before the VCS moves rather than during.
 *
 * Everything that makes this Forgejo instead of GitHub is in
 * src/lib/webhook-adapters.ts: the `X-Forgejo-*` headers, the unprefixed hex
 * signature, `pulls` rather than `pull` in a URL, and Forgejo Actions reporting
 * CI as `workflow_job`/`workflow_run` with external CI arriving as `status`.
 * Everything downstream is shared with the GitHub route.
 *
 * Point a Forgejo webhook (type `forgejo` or `gitea`, content type JSON) here
 * and set SQUAREUP_FORGEJO_WEBHOOK_SECRET. Without that secret this receiver
 * refuses every delivery, which is the same fail-closed rule the GitHub one
 * follows and for the same reason (#9).
 */
export async function POST(req: Request) {
  return handleWebhook(forgejoAdapter, req);
}
