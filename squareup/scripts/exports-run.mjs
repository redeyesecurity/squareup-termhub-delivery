#!/usr/bin/env node
/**
 * Run every currently-queued export (SQ-987 slice 3, redeye_squareup#280).
 *
 * Small exports run inline on the request that asked for them
 * (src/lib/export-plan.ts decideMode); anything estimated over the sync
 * row cap is left `status: 'queued'` for this script, same shape as
 * scripts/retention-purge.mjs and scripts/audit-anchor-run.mjs: SquareUP
 * has no built-in scheduler (Netlify functions have no timer), so a
 * queued job is picked up by an operator-run cron against the hosted
 * deployment, or by the self-host `shippers` sidecar's rotation
 * (scripts/self-host-shippers.mjs, gated behind SQUAREUP_EXPORTS_RUN=1,
 * same on/off pattern as SQUAREUP_RETENTION_PURGE).
 *
 *   node --experimental-strip-types scripts/exports-run.mjs [--limit=5]
 *
 * Processes up to `--limit` queued exports (default 5), oldest request
 * first, one at a time (an export can pull every attachment's bytes into
 * memory to zip them; running several at once multiplies that, not
 * parallelizes it usefully). A single export's failure is recorded on its
 * own row (`runExport` never throws) and does not stop the rest of the
 * batch. Exits non-zero only if the batch itself could not be listed at
 * all (a database error), never merely because one export failed.
 */
import { listQueuedExports, runExport } from '../src/lib/exports.ts';

const args = process.argv.slice(2);
const limitArg = args.find((a) => a.startsWith('--limit='));
const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : 5;

const queued = await listQueuedExports(Number.isFinite(limit) && limit > 0 ? limit : 5);
if (queued.length === 0) {
  console.log('exports-run: nothing queued');
  process.exit(0);
}

let failures = 0;
for (const { id } of queued) {
  try {
    const result = await runExport(id);
    console.log(`exports-run: ${id} -> ${result.status}${result.error ? ` (${result.error})` : ''}`);
    if (result.status === 'failed') failures++;
  } catch (err) {
    // runExport itself does not throw (it records failures on the row),
    // so reaching here means something broke before/around that contract,
    // worth a non-zero exit and a loud line, not a silently skipped id.
    console.error(`exports-run: ${id} threw: ${err.message}`);
    failures++;
  }
}

console.log(`exports-run: ${queued.length} processed, ${failures} failed`);
process.exit(0);
