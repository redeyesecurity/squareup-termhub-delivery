import { json } from '@/lib/api';
import { beginRequest, logger } from '@/lib/logger';
import { verifyCaverSignature } from '@/lib/caver-alert';
import { receiveCaverAlert } from '@/lib/caver-receiver';
import { receiveCaverUpdate } from '@/lib/caver-update-receiver';
import { isCaseUpdate } from '@/lib/caver-update';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Caver alerts in (SQ-992, part of SQ-982).
 *
 * The third webhook receiver, and deliberately not a third VCS adapter: a Caver
 * detection is not a pull request, an issue, or a check, so it does not go
 * through webhook-receiver.ts (resolve a code link, move a ticket). It carries
 * no VCS ref; it carries a detection. This route owns only what every webhook
 * route owns, the same five lines as github/forgejo: read the body once, verify
 * the signature, hand the rest to the receiver, answer. The decisions are in
 * caver-alert.ts, the writes in caver-receiver.ts.
 */

const SECRET_ENV = 'SQUAREUP_CAVER_WEBHOOK_SECRET';

export async function POST(req: Request) {
  // Carries no session credential by design, so it never calls `guard`; the
  // request-logging context is opened here, as the VCS routes do (SQ-484).
  beginRequest(req);
  const raw = await req.text();
  const verdict = verifyCaverSignature(raw, req.headers.get('x-caver-signature'), process.env[SECRET_ENV]);

  if (verdict === 'not_configured') {
    // An operator problem, reported distinctly from a bad signature so nobody
    // hunts for a wrong key when none is set.
    logger.error('caver.not_configured', `caver webhook refused: ${SECRET_ENV} is not set`, {});
    return json({
      error: {
        code: 'webhook_not_configured',
        message: `This receiver cannot verify signatures because no secret is configured, so it refuses everything. Set ${SECRET_ENV}.`,
      },
    }, 503);
  }
  if (verdict === 'bad_signature') {
    return json({ error: { code: 'bad_signature', message: 'Signature did not verify.' } }, 401);
  }

  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(raw); } catch { /* recorded by the receiver as an empty payload */ }

  // Two things arrive on this one receiver: a detection (opens a case) and,
  // since #246, a case_update (moves the case Caver is linked to). The kind is
  // decided here, once, from the X-Caver-Event header or the body's `kind`.
  if (isCaseUpdate(payload, req.headers.get('x-caver-event'))) {
    const result = await receiveCaverUpdate(payload, req.headers.get('x-caver-delivery'));
    return json({ ok: true, ...result });
  }
  const result = await receiveCaverAlert(payload, req.headers.get('x-caver-delivery'));
  return json({ ok: true, ...result });
}
