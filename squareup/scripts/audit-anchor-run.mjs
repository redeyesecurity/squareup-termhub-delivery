#!/usr/bin/env node
/**
 * Run one anchor pass: deposit the current audit chain head into Caver's
 * Evidence Locker (SQ-987 slice 1, redeye_squareup#272).
 *
 * SquareUP has no built-in scheduler of its own: the hosted deployment runs
 * on Netlify functions, which have no timer, and this repo's existing
 * cadence work (the claim reaper, the log/collection shippers) all run as
 * an EXTERNAL cron calling a script directly, or (self-host, SQ-994) the
 * `shippers` sidecar loop in docker-compose.yml
 * (scripts/self-host-shippers.mjs), which already runs caver-shipper.mjs and
 * friends on a cadence the same way. This script is written to fit either:
 * it does one pass and exits, so it composes with cron, systemd timers, or a
 * loop like self-host-shippers.mjs adding it to its own rotation.
 *
 * Documented cadence (docs/AUDIT.md "Anchoring"): hourly.
 *
 *   0 * * * * doppler run -p squareup -c prd -- \
 *     node --experimental-strip-types scripts/audit-anchor-run.mjs [--tenant=default]
 *
 * A tenant with nothing new to anchor, or one anchored LOCALLY ONLY because
 * SQUAREUP_AUDIT_ANCHOR_OBJECT or the Caver sync envs are unset, are both a
 * clean exit 0: neither is a fault, and anchorTenant() already logs why.
 * This exits non-zero only when the pass itself errored.
 */
import { anchorTenant } from '../src/lib/audit-anchor.ts';
import { recordAudit } from '../src/lib/audit.ts';

const tenantArg = process.argv.slice(2).find((a) => a.startsWith('--tenant='));
const tenant = tenantArg ? tenantArg.slice('--tenant='.length) : 'default';

const result = await anchorTenant(tenant);
console.log(JSON.stringify(result));

// The same shape of row POST /api/v1/admin/audit/anchor writes, so an anchor
// triggered by a person and one triggered by this cron read the same way in
// the trail, apart from the actor: this one is a named system actor, never a
// real admin's identity borrowed for a job nobody asked them to run.
await recordAudit(
  { actor: { id: null, handle: 'audit-anchor-cron', kind: 'agent' }, tenant },
  {
    action: 'audit.anchor',
    objectType: 'audit_chain_head',
    objectId: tenant,
    detail: {
      ok: result.ok,
      seq: result.seq ?? null,
      hash: result.hash ?? null,
      deposited: result.deposited,
      locker_id: result.locker_id ?? null,
      reason: result.reason ?? null,
    },
  }
);

if (!result.ok && result.reason === 'error') {
  console.error(`audit anchor failed: ${result.detail ?? 'unknown error'}`);
  process.exit(1);
}
process.exit(0);
