import { logger } from './logger';
import { buildActionRequest, canonicalActionBody, signActionBody, type CaverActionRequest } from './caver-action';

/**
 * Caver actions out: the client (SQ-992, part of SQ-982).
 *
 * The thin half. It POSTs a signed CaverActionRequest to Caver's action
 * endpoint. It is INERT by decision: all three envs must be set or it does
 * nothing, and nothing in the app calls sendCaverAction yet. Caver's endpoint
 * does not exist; this ships so the contract is real and reviewable with zero
 * live blast radius. Wiring a real caller (a chat command, a case-UI button) is
 * a later PR, gated on Caver's endpoint existing AND SQ-1001's approval model.
 *
 * Fail-closed, together: URL, SECRET and ENABLED gate as one. A half-configured
 * deployment (URL set, ENABLED forgotten, or the reverse) stays fully inert and
 * says so, rather than half-sending. This mirrors githubclose.ts's single-env
 * guard and the webhook receivers' 503-naming-the-var posture, with its own
 * credential per direction (never the inbound webhook secret).
 *
 * Best-effort, never throws: an action callback that blew up must not take down
 * the request that asked for it, the same discipline echo.ts keeps.
 */

const URL_ENV = 'SQUAREUP_CAVER_ACTION_URL';
const SECRET_ENV = 'SQUAREUP_CAVER_ACTION_SECRET';
const ENABLED_ENV = 'SQUAREUP_CAVER_ACTION_ENABLED';

export type SendOutcome =
  | { sent: true; id: string; status: number }
  | { sent: false; reason: 'not_configured' | 'invalid' | 'error'; detail?: string };

/** True only when every one of the three envs is present. */
export function actionsEnabled(): boolean {
  return Boolean(process.env[ENABLED_ENV]?.trim() && process.env[URL_ENV]?.trim() && process.env[SECRET_ENV]?.trim());
}

export async function sendCaverAction(input: Parameters<typeof buildActionRequest>[0]): Promise<SendOutcome> {
  if (!actionsEnabled()) {
    logger.info('caver.action_not_configured',
      `caver actions out is inert: set ${ENABLED_ENV}, ${URL_ENV} and ${SECRET_ENV} to enable`, {});
    return { sent: false, reason: 'not_configured' };
  }
  const built = buildActionRequest(input);
  if (!built.ok) {
    logger.error('caver.action_invalid', `caver action refused: ${built.error}`, {});
    return { sent: false, reason: 'invalid', detail: built.error };
  }
  const req: CaverActionRequest = built.request;
  const body = canonicalActionBody(req);
  const url = process.env[URL_ENV]!.trim();
  const secret = process.env[SECRET_ENV]!.trim();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-caver-action-signature': signActionBody(body, secret),
        'x-caver-action-id': req.id,
      },
      body,
    });
    logger.info('caver.action_sent', `caver action ${req.verb} sent`,
      { verb: req.verb, id: req.id, status: res.status, case: req.case_key });
    return { sent: true, id: req.id, status: res.status };
  } catch (err) {
    logger.error('caver.action_error', `caver action ${req.verb} failed to send: ${(err as Error).message}`,
      { verb: req.verb, id: req.id });
    return { sent: false, reason: 'error', detail: (err as Error).message };
  }
}
