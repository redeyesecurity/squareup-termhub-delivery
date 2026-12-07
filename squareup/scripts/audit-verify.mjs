#!/usr/bin/env node
/**
 * Walk a tenant's audit chain and prove it, or say exactly where it breaks
 * (SQ-987 slice 1, redeye_squareup#272).
 *
 * Recompute every row's hash from its own fields with the pure function in
 * src/lib/audit-chain.ts, and confirm each row's `prev_hash` is the row
 * before it's `hash`, in order, with no seq skipped. Any of the three
 * failing means the chain was broken (a gap, a row whose stored hash does
 * not match what its own fields would produce, or a prev_hash that does not
 * point at what actually came before) and this exits non-zero naming the
 * first place it happened.
 *
 * A FAILED WRITE IS NOT A GAP (redeye_squareup#466). seq is taken from the
 * last row that exists, so a row that was never inserted leaves the chain
 * contiguous. What a failed write leaves instead is an `audit.write_failed`
 * row in its place (src/lib/audit-write.ts), and this lists and counts
 * them: WRITE FAILURES below. When even that row could not be written, the
 * only trace is an `audit.write_lost` line in app_logs (14-day retention)
 * and the platform log; this counts the app_logs ones it can still see,
 * and says that the chain cannot show them. Neither makes the run fail: the
 * chain is intact, and these say where it is incomplete.
 *
 * One exception, and it is reported, never silent (redeye_squareup#464):
 * before 0.106.1 a JS Date in `detail` hashed as `{}` while the row stored
 * its ISO string. Such a row is listed as LEGACY with the field names, which
 * were never tamper-protected, and only until the first row the fixed writer
 * made; see verifyAuditChain in src/lib/audit-chain.ts and docs/AUDIT.md.
 *
 * Reads with SQUAREUP_DATABASE_URL (the app role: select-only against this
 * table is enough, by design, since squareup_app cannot write a second copy
 * of a row to check against itself).
 *
 * Usage:
 *   doppler run -p squareup -c prd -- \
 *     node --experimental-strip-types scripts/audit-verify.mjs [--tenant=default] [--from-anchor]
 *
 * `--from-anchor` starts from the last anchored head in
 * squareup.audit_chain_heads instead of seq 1 as a PERFORMANCE shortcut when
 * the full chain is still present: the prefix before an anchor is exactly
 * what that anchor already proved against Caver's Evidence Locker, so a full
 * re-walk of it on every run is work this script does not need to redo to
 * catch a break introduced since.
 *
 * SEPARATELY, and unconditionally (SQ-987 slice 2, redeye_squareup#274):
 * retention's purge deletes the audit prefix at or before a qualifying
 * anchor (src/lib/retention-plan.ts), so seq 1 can legitimately be GONE.
 * When the lowest seq still present is not 1, this script does not treat
 * that as a break by default -- it bridges from the tenant's anchored head
 * instead, using the head's own stored `hash` as the `prev_hash` to verify
 * the first retained row against, exactly the way `--from-anchor` already
 * does when the full chain is present. That bridge only succeeds when the
 * anchor's seq is EXACTLY one below the first retained row: any other gap
 * (no anchor at all, or an anchor that does not reach far enough) is not
 * explained by a purge and is reported as broken, same as any other gap.
 * Either way, the base this run actually verified from is printed, so an
 * operator never has to guess whether a clean result covered the whole
 * chain or started partway through it.
 */
import pg from 'pg';
import { connectionFor } from './lib/restore-schema.mjs';
import { LEGACY_DATE_FIX, verifyAuditChain } from '../src/lib/audit-chain.ts';

const url = process.env.SQUAREUP_DATABASE_URL;
if (!url) {
  console.error('SQUAREUP_DATABASE_URL is not set. Run under `doppler run -p squareup -c prd --`.');
  process.exit(1);
}

const args = process.argv.slice(2);
const tenantArg = args.find((a) => a.startsWith('--tenant='));
const tenant = tenantArg ? tenantArg.slice('--tenant='.length) : 'default';
const fromAnchor = args.includes('--from-anchor');

const client = new pg.Client(connectionFor(url).clientConfig);
await client.connect();

const [{ rows: anchorRows }, { rows: minRows }] = await Promise.all([
  client.query(`select seq, hash from squareup.audit_chain_heads where tenant = $1`, [tenant]),
  client.query(`select min(seq) as first_seq from squareup.audit_events where tenant = $1`, [tenant]),
]);
const anchor = anchorRows.length ? { seq: Number(anchorRows[0].seq), hash: anchorRows[0].hash } : null;
const firstSeq = minRows[0]?.first_seq == null ? null : Number(minRows[0].first_seq);

let startSeq;
let chainPrevHash;
let base;

if (firstSeq === null) {
  console.log(`no audit_events for tenant ${tenant} yet; nothing to verify`);
  await client.end();
  process.exit(0);
} else if (firstSeq === 1) {
  if (fromAnchor && anchor) {
    startSeq = anchor.seq + 1;
    chainPrevHash = anchor.hash;
    base = `anchor seq=${anchor.seq} (optimization: full chain is present, --from-anchor skips re-walking the proven prefix)`;
  } else {
    startSeq = 1;
    chainPrevHash = null;
    base = 'seq 1 (full chain)';
  }
} else if (anchor && anchor.seq + 1 === firstSeq) {
  // The only gap a retention purge can legitimately leave: everything up to
  // and including a qualifying anchor removed, nothing after it touched.
  startSeq = firstSeq;
  chainPrevHash = anchor.hash;
  base = `anchor seq=${anchor.seq} (rows 1..${anchor.seq} were purged; bridging from the anchored head's own hash)`;
} else {
  const explain = anchor
    ? `the anchor is at seq=${anchor.seq}, which does not reach seq ${firstSeq - 1}`
    : 'no anchor is recorded for this tenant at all';
  console.error(`\nBROKEN: seq 1 is missing (first retained row is seq ${firstSeq}) and ${explain}.`);
  console.error('This is not a shape retention\'s purge produces on its own (it only ever removes a prefix up to and including a qualifying anchor); treat it as a real gap.');
  await client.end();
  process.exit(1);
}

// `at` is read as a native timestamptz, not cast to text: node-pg parses it
// into a JS Date, and `.toISOString()` on that reproduces the exact string
// recordAudit hashed, because every row was written from
// `new Date().toISOString()` (millisecond precision) into a microsecond-
// precision column, which is a lossless round trip. Casting to `::text`
// here would NOT be: Postgres's own text rendering of a timestamptz uses a
// different format (a space instead of "T", an offset instead of "Z"), so
// every row would recompute to the WRONG hash and this script would report
// every single one as broken, which is a bug in the checker, not the chain.
const { rows } = await client.query(
  `select seq, at, actor_id, actor_handle, actor_kind, action, object_type, object_id,
          project_key, room_key, request_id, detail, prev_hash, hash
     from squareup.audit_events
    where tenant = $1 and seq >= $2
    order by seq asc`,
  [tenant, startSeq]
);
// Losses the chain cannot show: the audit row AND its audit.write_failed row
// both failed (#466). app_logs is prunable (14 days) and select-only for this
// role is enough; a read failure is reported, never mistaken for zero.
let lost = null;
try {
  const { rows: lostRows } = await client.query(
    `select count(*)::int as n, min(ts) as first_ts, max(ts) as last_ts
       from squareup.app_logs
      where event = 'audit.write_lost' and coalesce(fields->>'tenant', 'default') = $1`,
    [tenant]
  );
  lost = lostRows[0] ?? { n: 0 };
} catch (err) {
  lost = { error: err.message };
}
await client.end();

console.log(`verifying tenant=${tenant}: ${rows.length} row(s) from seq ${startSeq}`);
console.log(`base: ${base}`);

// The walk itself is pure (src/lib/audit-chain.ts verifyAuditChain), so
// scripts/audit-legacy-check.mjs pins it, legacy gate included, with no
// database.
const report = verifyAuditChain(
  tenant,
  rows.map((row) => ({ ...row, seq: Number(row.seq), at: row.at instanceof Date ? row.at.toISOString() : String(row.at) })),
  startSeq,
  chainPrevHash,
);
const { broken, lastSeq, legacy } = report;

// Rows written before 0.106.1 with a Date in detail (#464). Not tampering,
// and not verified either: the named fields were never in the hash, so
// their current values are attested by nothing. Listed every run, counted
// apart from verified rows, and never folded into "intact".
if (legacy.length) {
  const SHOW = 50;
  console.log(`\nLEGACY: ${legacy.length} row(s) with a legacy unhashed field (${LEGACY_DATE_FIX}).`);
  console.log('Every other field of these rows verified; the named fields were NOT tamper-protected when written and are not now.');
  for (const l of legacy.slice(0, SHOW)) {
    console.log(`  seq ${l.seq} ${l.action}: legacy unhashed field(s) ${l.fields.join(', ')}`);
  }
  if (legacy.length > SHOW) console.log(`  ... and ${legacy.length - SHOW} more`);
}
if (report.legacyClosedAt !== null) {
  console.log(`legacy window closed at seq ${report.legacyClosedAt} (first row from the fixed writer); every row after it verified strictly`);
}

// Audit rows that could not be written (#466), each in the chain in its
// place. Verified like every other row before it is counted.
const { writeFailed } = report;
console.log(`\nWRITE FAILURES: ${writeFailed.length} audit.write_failed row(s) in the verified range`
  + (writeFailed.length ? ' (an audit row that could not be written; this row stands in its place)' : ''));
if (writeFailed.length) {
  const refused = writeFailed.filter((w) => w.outcome === 'refused').length;
  console.log(`  ${refused} refused (the action was not carried out), ${writeFailed.length - refused} proceeded (the action happened, its own row is missing)`);
  const SHOW = 50;
  for (const w of writeFailed.slice(0, SHOW)) {
    console.log(`  seq ${w.seq}: ${w.failed_action} ${w.outcome} (${w.error_code})`);
  }
  if (writeFailed.length > SHOW) console.log(`  ... and ${writeFailed.length - SHOW} more`);
}
if (lost && 'error' in lost) {
  console.log(`WRITE LOST: could not read app_logs (${lost.error}); losses the chain cannot show are UNKNOWN for this run`);
} else {
  console.log(`WRITE LOST: ${lost.n} audit.write_lost line(s) in app_logs (last 14 days only)`
    + (lost.n ? `, ${new Date(lost.first_ts).toISOString()} to ${new Date(lost.last_ts).toISOString()}: an audit row and its write_failed row both failed, so the chain cannot show these` : ''));
}

if (broken) {
  console.error(`\nBROKEN at seq ${broken.seq}: ${broken.reason}`);
  console.error(`checked ${report.checked} row(s); the chain is intact through seq ${lastSeq === startSeq - 1 ? '(none, break is the first row checked)' : lastSeq}`);
  process.exit(1);
}

const verified = report.v1 + report.v2;
console.log(
  `\nchain intact: ${rows.length} row(s) through seq ${lastSeq}: ${verified} fully verified`
  + (legacy.length ? `, ${legacy.length} legacy (see above, fields not tamper-protected)` : '')
  + (writeFailed.length ? `, ${writeFailed.length} write_failed (see above)` : '')
);
process.exit(0);
