#!/usr/bin/env node
/**
 * Which connection failures the backup's verify stage retries (#254).
 *
 * The classifier is the whole decision: retrying too widely sits on a dead
 * pooler for the rest of the hour and hides a real credential failure behind
 * three identical attempts, and retrying too narrowly leaves the 2026-09-19
 * 17:30 run failing exactly as it did, with the artefact already safely in the
 * bucket.
 *
 *   node scripts/backup-retry-check.mjs
 */
// IMPORTED, not scraped. The predicate used to be a private function inside
// scripts/backup.mjs, which runs its whole pipeline on import, so this check
// extracted the source text with a regex and eval'd it. It lives in
// scripts/lib/restore-schema.mjs now because the end-of-run drop of the verify
// schema needs the same classifier (#192), and a library can simply be
// imported: the check still needs no database, no bucket and no Doppler token,
// and it now tests the function the backup calls rather than a copy of its
// text. That distinction is the one #188 was taught the hard way.
import { isPoolerBlip } from './lib/restore-schema.mjs';

let bad = 0;
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) bad++;
}

// THE ONE THAT HAPPENED. Verbatim from run 35458599746.
check('the EAUTHQUERY that failed the 17:30 run is retried',
  isPoolerBlip({ code: 'XX000', message: '(EAUTHQUERY) auth_query secret check timed out' }));

// The other Supavisor condition that clears on its own.
check('a saturated pooler is retried',
  isPoolerBlip({ code: 'XX000', message: 'Max client connections reached' }));

// A WRONG PASSWORD MUST NOT BE RETRIED. It fails the same way three times, so
// retrying only delays the report and makes the log read like a flapping
// service rather than a credential that needs changing.
check('a bad password is not retried',
  !isPoolerBlip({ code: '28P01', message: 'password authentication failed for user "postgres"' }));
check('a missing database is not retried',
  !isPoolerBlip({ code: '3D000', message: 'database "squareup" does not exist' }));
check('a refused connection is not retried',
  !isPoolerBlip({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.0.0.1:5432' }));

// XX000 IS POSTGRES'S CATCH-ALL internal error and Supavisor reuses it, so the
// code alone is not the signal. Matching on it would retry unrelated server
// faults for nine seconds before reporting them.
check('XX000 alone is not enough',
  !isPoolerBlip({ code: 'XX000', message: 'internal error: something else entirely' }));

// And the text alone is not enough either: a query RESULT containing the words
// is not a connection failure.
check('the words alone are not enough',
  !isPoolerBlip({ code: '42601', message: 'syntax error at or near "auth_query"' }));

// Shapes that must not throw on the way to a decision.
check('an undefined error is not retried', !isPoolerBlip(undefined));
check('an error with no message is not retried', !isPoolerBlip({ code: 'XX000' }));

console.log(bad ? `\nbackup-retry-check: ${bad} case(s) failed` : '\nbackup-retry-check: OK');
process.exit(bad ? 1 : 0);
