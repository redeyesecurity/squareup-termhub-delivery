import { NextResponse, type NextRequest } from 'next/server';
import { beginRequest, finishRequest } from '@/lib/logger';
import {
  authorizationUrl, loginCodeFor, newTransaction, OidcError, oidcConfig, sealTransaction,
  txCookieName, txCookieOptions,
} from '@/lib/oidc';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'no-store' };

/** Starts a sign-in: mints state, nonce and verifier, binds them to this browser, sends it to the IdP. */
export async function GET(req: NextRequest) {
  // Path only is logged, so `next` stays out of the access line (logger.ts).
  beginRequest(req);
  const config = oidcConfig();
  if (!config) {
    finishRequest(404, { code: 'oidc_not_configured' });
    return new NextResponse(null, { status: 404, headers: NO_STORE });
  }
  try {
    const tx = newTransaction(req.nextUrl.searchParams.get('next'));
    const target = await authorizationUrl(config, tx);
    const res = NextResponse.redirect(target, { status: 303, headers: NO_STORE });
    res.cookies.set(txCookieName(config), await sealTransaction(config, tx), txCookieOptions(config));
    finishRequest(303);
    return res;
  } catch (err) {
    const reason = err instanceof OidcError ? err.reason : 'discovery_failed';
    finishRequest(303, { code: reason });
    return NextResponse.redirect(new URL(`/login?e=${loginCodeFor(reason)}`, `${config.publicUrl}/`), { status: 303, headers: NO_STORE });
  }
}
