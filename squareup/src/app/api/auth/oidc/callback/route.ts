import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import { auditCtx, recordAudit } from '@/lib/audit';
import { q } from '@/lib/db';
import { beginRequest, currentRequestId, finishRequest } from '@/lib/logger';
import { logEvent } from '@/lib/model';
import {
  exchangeCode, loginCodeFor, OIDC_SESSION_TTL_SECONDS, OidcError, oidcConfig, openTransaction,
  requireMappedGroup, resolveActor, sameSecret, txCookieName, txCookieOptions, verifyIdToken,
  type OidcConfig, type OidcReason,
} from '@/lib/oidc';
import { clientIp } from '@/lib/throttle';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * Before the IdP has vouched for anything, a request here is a stranger with a
 * URL: those failures go to the access line only. Writing them to the audit trail
 * would hand anybody an unauthenticated way to take the chain's advisory lock.
 */
const UNVERIFIED: ReadonlySet<OidcReason> = new Set<OidcReason>([
  'state_missing', 'state_mismatch', 'issuer_param_mismatch', 'idp_error', 'code_missing',
  'discovery_failed', 'token_exchange_failed', 'internal_error',
]);

function redirect(config: OidcConfig, path: string) {
  const res = NextResponse.redirect(new URL(path, `${config.publicUrl}/`), { status: 303, headers: NO_STORE });
  // One use, whatever the outcome.
  res.cookies.set(txCookieName(config), '', txCookieOptions(config, 0));
  return res;
}

export async function GET(req: NextRequest) {
  // Path only is logged, so the code and state in the query stay out of it (logger.ts).
  beginRequest(req);
  const config = oidcConfig();
  if (!config) {
    finishRequest(404, { code: 'oidc_not_configured' });
    return new NextResponse(null, { status: 404, headers: NO_STORE });
  }
  const params = req.nextUrl.searchParams;
  const ip = clientIp(req);
  try {
    const tx = await openTransaction(config, req.cookies.get(txCookieName(config))?.value);
    // Before anything else in the query is believed, `error` included.
    if (!sameSecret(params.get('state') ?? '', tx.state)) throw new OidcError('state_mismatch');
    // RFC 9207. Keycloak sends it; a response naming another issuer is a mix-up.
    const iss = params.get('iss');
    if (iss !== null && iss !== config.issuer) throw new OidcError('issuer_param_mismatch');
    if (params.get('error')) throw new OidcError('idp_error');
    const code = params.get('code');
    if (!code) throw new OidcError('code_missing');

    const identity = await verifyIdToken(config, await exchangeCode(config, code, tx), tx);
    requireMappedGroup(config, identity);
    const actor = await resolveActor(config, identity);

    await q(`update squareup.actors set last_seen_at = now() where id = $1`, [actor.id]);
    await logEvent({ actor_id: actor.id, kind: 'auth.succeeded', to_value: actor.handle, payload: { ip, via: 'oidc' } }).catch(() => {});
    await recordAudit(auditCtx(req, { id: actor.id, handle: actor.handle, kind: 'human' }, { requestId: currentRequestId() }), {
      action: 'login.success', objectType: 'session', objectId: actor.handle,
      detail: { ip, via: 'oidc' },
    });
    finishRequest(303);
    const res = redirect(config, tx.next);
    res.cookies.set(SESSION_COOKIE, signSession(actor.id, OIDC_SESSION_TTL_SECONDS), {
      httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', path: '/', maxAge: OIDC_SESSION_TTL_SECONDS,
    });
    return res;
  } catch (err) {
    // An unexpected throw (the database, say) is not logged at all beyond this: its message could quote anything.
    const reason: OidcReason = err instanceof OidcError ? err.reason : 'internal_error';
    if (!UNVERIFIED.has(reason)) {
      const username = err instanceof OidcError ? err.username : null;
      const objectId = username ?? 'oidc';
      await logEvent({ kind: 'auth.failed', to_value: objectId, payload: { ip, via: 'oidc', reason } }).catch(() => {});
      await recordAudit(auditCtx(req, { id: null, handle: objectId, kind: 'human' }, { requestId: currentRequestId() }), {
        action: 'login.failure', objectType: 'session', objectId,
        detail: { reason, via: 'oidc', ip },
      });
    }
    finishRequest(303, { code: reason });
    return redirect(config, `/login?e=${loginCodeFor(reason)}`);
  }
}
