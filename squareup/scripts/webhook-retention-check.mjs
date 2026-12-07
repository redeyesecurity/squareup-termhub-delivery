#!/usr/bin/env node
/**
 * webhook_events retention, checked deterministically (redeye_squareup#191,
 * SQ-1426).
 *
 * The failure here is silent twice over. A receiver that inserts a
 * `webhook_events` row and never calls the prune grows the table without bound,
 * and the symptom arrives months later as a database that cannot extend a
 * relation (the 2026-09-07 outage). And a prune that lost its advisory lock or
 * its batch cap looks identical to one that kept them until the fleet stacks
 * concurrent deletes under load (#223). Neither raises an error anywhere, so
 * both are asserted here, from the source.
 *
 *   node --experimental-strip-types scripts/webhook-retention-check.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';

// Source text only. webhook-retention.ts imports ./db, which opens a pool on
// import, so loading the module here would need a database; the properties
// asserted are all visible in the text.

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// --- every receiver that writes a webhook_events row prunes it ---------------
const lib = 'src/lib';
const writers = readdirSync(lib)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .filter((f) => /insert into squareup\.webhook_events/.test(readFileSync(`${lib}/${f}`, 'utf8')));
check('at least the three receivers insert into webhook_events (this check read something)',
  writers.length >= 3, `(${writers.join(', ')})`);
for (const f of writers) {
  const src = readFileSync(`${lib}/${f}`, 'utf8');
  check(`${f} prunes webhook_events after inserting into it`,
    /pruneWebhookEvents\(\)/.test(src) && /from '\.\/webhook-retention'/.test(src));
}

// --- the prune itself keeps the properties that make it safe -----------------
const prune = readFileSync(`${lib}/webhook-retention.ts`, 'utf8');
const retention = (prune.match(/export const WEBHOOK_EVENTS_RETENTION = '([^']+)'/) || [])[1];
check('retention is a fortnight, not forever and not a day',
  retention === '14 days', `(${retention})`);
check('the delete takes a session advisory lock so instances do not stack deletes (#223)',
  /pg_try_advisory_xact_lock\(\$1\)/.test(prune) && /where g\.got/.test(prune));
check('the advisory lock key differs from the app_logs prune',
  /PRUNE_LOCK_KEY = 74583243/.test(prune) && !/74583242\b(?!.*app_logs)/.test(prune.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
check('one prune is bounded by a batch limit',
  /limit \$2/.test(prune) && /PRUNE_BATCH = \d+/.test(prune));
check('the cut is on received_at, which webhook_events_recv_idx indexes',
  /w\.received_at < now\(\) - interval/.test(prune));
check('a failed prune is swallowed, never a failed delivery',
  /catch \{/.test(prune));
check('the prune is gated to once an hour per instance',
  /PRUNE_INTERVAL_MS = 60 \* 60 \* 1000/.test(prune));

// --- the receive path never awaits the prune's result ------------------------
for (const f of writers) {
  const src = readFileSync(`${lib}/${f}`, 'utf8');
  check(`${f} fires the prune without awaiting it (void), so a slow prune cannot slow a delivery`,
    /void pruneWebhookEvents\(\);/.test(src) && !/await pruneWebhookEvents/.test(src));
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall webhook retention checks passed');
process.exit(failures ? 1 : 0);
