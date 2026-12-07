#!/usr/bin/env node
/**
 * Run one retention purge pass (SQ-987 slice 2, redeye_squareup#274).
 *
 * Same call `POST /api/v1/admin/retention/purge` makes, written to run
 * either as an operator-run script against the hosted deployment (Netlify
 * has no built-in timer, same reasoning as scripts/audit-anchor-run.mjs) or
 * wired into the self-host `shippers` sidecar loop's rotation
 * (docker-compose.yml, scripts/self-host-shippers.mjs) as a nightly step at
 * 03:00 local, gated behind `SQUAREUP_RETENTION_PURGE=1` and off by default:
 * a self-host customer who never configured a retention policy should never
 * find rows missing they did not ask to have deleted.
 *
 *   node --experimental-strip-types scripts/retention-purge.mjs [--dry-run] [--tenant=default] [--cap=10000]
 *
 * Real by default (`--dry-run` opts IN to a dry run), the opposite of the
 * API route's body default: a script invoked directly is already the
 * deliberate act, same as `scripts/backup.mjs` or `scripts/audit-anchor-run.mjs`
 * running for real with no confirmation prompt. `--dry-run` is how an
 * operator previews counts before trusting a newly-configured policy.
 */
import { runPurge } from '../src/lib/retention.ts';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const tenantArg = args.find((a) => a.startsWith('--tenant='));
const tenant = tenantArg ? tenantArg.slice('--tenant='.length) : 'default';
const capArg = args.find((a) => a.startsWith('--cap='));
const cap = capArg ? Number(capArg.slice('--cap='.length)) : undefined;

try {
  const result = await runPurge(
    { actor: { id: null, handle: 'retention-purge-cron', kind: 'agent' }, tenant },
    { tenant, dryRun, cap }
  );
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
} catch (err) {
  console.error(`retention purge failed: ${err.message}`);
  process.exit(1);
}
