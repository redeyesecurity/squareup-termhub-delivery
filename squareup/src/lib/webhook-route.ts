import { json } from './api';
import { beginRequest, logger } from './logger';
import { type WebhookAdapter, firstHeader, verifySignature } from './webhook-adapters';
import { receive } from './webhook-receiver';

/**
 * What a webhook route owns, for every provider (SQ-10).
 *
 * Read the body once, verify the signature, hand the rest to the adapter and
 * the receiver, answer. A route that does more than this is a second receiver
 * in disguise, so both of them are five lines and this is the only copy.
 */
export async function handleWebhook(adapter: WebhookAdapter, req: Request): Promise<Response> {
  // This route carries no credential by design, so it never calls `guard`, and
  // the request logging context it would have opened has to be opened here
  // (SQ-484). It is the route where that matters most: a delivery the forge
  // sent and SquareUP refused is invisible from both ends otherwise.
  beginRequest(req);
  const raw = await req.text();
  const header = (name: string) => req.headers.get(name);
  const verdict = verifySignature(adapter, raw, header, process.env[adapter.secretEnv]);

  if (verdict === 'not_configured') {
    // Distinct from a bad signature on purpose: this one is an operator
    // problem, and reporting it as "your signature is wrong" would send
    // somebody hunting in the wrong place.
    logger.error('webhook.not_configured',
      `webhook refused: ${adapter.secretEnv} is not set`,
      { provider: adapter.provider });
    return json({
      error: {
        code: 'webhook_not_configured',
        message: `This receiver cannot verify signatures because no secret is configured, so it refuses everything. Set ${adapter.secretEnv}.`,
      },
    }, 503);
  }
  if (verdict === 'bad_signature') {
    return json({ error: { code: 'bad_signature', message: 'Signature did not verify.' } }, 401);
  }

  const event = firstHeader(adapter.eventHeaders, header) ?? 'unknown';
  const deliveryId = firstHeader(adapter.deliveryHeaders, header);
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(raw); } catch { /* recorded below as an empty payload */ }

  const result = await receive(adapter, adapter.normalize(event, payload), deliveryId, payload);
  return json({ ok: true, ...result });
}
