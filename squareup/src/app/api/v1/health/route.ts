import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The cold-start probe (#44, SQ-1430).
 *
 * The first request to an idle deploy took 10.3s and came back 502: a function
 * cold start blowing through Netlify's synchronous window, so whoever hits an
 * idle instance gets an error page. #44 collected enough to rule out our bundle
 * (3.9 MB of app code, `pg` external, the AWS SDK traced out of the function)
 * and left one question: is the 10s the runtime booting, or is it us?
 *
 * Nothing in the repo could answer that, because there was nothing cheap to
 * ask. The 10.3s was measured on this very path while it did not exist, so what
 * it timed was Next rendering the HTML not-found page through the root layout,
 * and the warm-up step in preview.yml absorbed the 502 without recording how
 * long it waited. Against production today, with a key, `/api/v1/health` is a
 * 404 whose body is `<!DOCTYPE html>` and `/api/v1/me` answers 200 in 0.50s;
 * neither number separates the platform from the app.
 *
 * So this route reports the instance's own accounting of its start:
 *
 *   `process_uptime_ms`      how long this node process has been alive. On a
 *                            cold instance's first request this is the age of
 *                            the instance, so ~10000 here says the time went
 *                            on the platform before our code ran.
 *   `runtime_bootstrap_ms`   of that, the part spent before this module was
 *                            first evaluated: node booting, the Netlify
 *                            handler, Next's server bootstrap. The number #44
 *                            asks for.
 *   `module_age_ms`          since this module was evaluated, so bootstrap and
 *                            module age add up to the uptime.
 *   `cold`                   whether this is the first request this instance
 *                            has answered here. It bites on every new
 *                            instance, not only the first (#44 saw cold
 *                            instances 502 mid-probe under name-race's 24-way
 *                            burst), so the flag has to be per instance rather
 *                            than per deploy.
 *
 * IT IMPORTS NOTHING OF OURS, and that is the whole design rather than
 * laziness. A probe measures its own module graph: pulling in `@/lib/api` for
 * `json()` would pull `@/lib/logger` and `@/lib/db`, and `require('pg')` on the
 * cold path is exactly the cost under measurement. That is why it is on
 * EXCEPTIONS in scripts/guard-coverage-check.mjs instead of calling `guard()`,
 * why it answers with `NextResponse` and no access line, and why
 * scripts/cold-start-check.mjs reds if an import of ours ever appears here.
 *
 * `no-store` matters as much: a cached health answer reports the uptime of
 * whichever instance was cold once and measures nothing afterwards.
 *
 * It carries no credential check because a keep-warm ping or an uptime monitor
 * has no key to offer, so it says nothing a caller could not learn by timing
 * two requests: no version, no configuration, no counts from the database. It
 * reaches no database at all, which is also what makes it safe to leave
 * unguarded, since there is nothing here for an unauthenticated flood to
 * exhaust.
 */
const MODULE_EVALUATED_AT_MS = Date.now();
const MODULE_EVALUATED_AT_UPTIME_MS = Math.round(process.uptime() * 1000);

let answered = 0;

export async function GET() {
  answered += 1;
  return NextResponse.json(
    {
      ok: true,
      cold: answered === 1,
      answered,
      process_uptime_ms: Math.round(process.uptime() * 1000),
      runtime_bootstrap_ms: MODULE_EVALUATED_AT_UPTIME_MS,
      module_age_ms: Date.now() - MODULE_EVALUATED_AT_MS,
    },
    { headers: { 'cache-control': 'no-store' } }
  );
}
