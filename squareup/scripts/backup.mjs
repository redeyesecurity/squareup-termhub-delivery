#!/usr/bin/env node
/**
 * Hourly backup of SquareUP, verified before it is called one (#30, SQ-342).
 *
 *   dump    pg_dump of the squareup schema, as the owner (the app role cannot
 *           read pg_catalog widely enough to dump cleanly, and should not), WITH
 *           its privileges, plus pg_dumpall of the cluster's roles and grants as
 *           a second artefact beside it. A restore of tables nobody can read is
 *           not a restore (#193).
 *   pack    gzip, then AES-256-GCM with SQUAREUP_BACKUP_KEY. Random 12-byte IV
 *           prepended, 16-byte tag appended, same envelope as the CRM's backup
 *           so one restore story covers both.
 *   store   (the "upload" stage; #432: the default store is a LOCAL DIRECTORY,
 *           the S3 bucket is behind SQUAREUP_BACKUP_BACKEND=s3, see
 *           scripts/lib/backup-store.mjs)
 *           hourly/<stamp>.sql.gz.enc and hourly/<stamp>.roles.sql.gz.enc every
 *           run, plus daily/<stamp> and
 *           monthly/<yyyy-mm> whenever the day or the month does not have one
 *           yet, which repairs a slot the scheduler drifted past. Every object
 *           is stamped with the check value of the key that wrote it, so a
 *           rotation cannot leave the store ambiguous. S3 lifecycle, or on a local
 *           directory scripts/lib/backup-retention.mjs after a VERIFIED run,
 *           does the rest.
 *   verify  the SAME bytes that were uploaded are restored into a THROWAWAY
 *           LOCAL Postgres (scripts/pg-scratch.sh, loopback only, SQ-1608), never
 *           the production database, and every table is compared against the
 *           dump snapshot by row count AND by content digest. Counts alone cannot see an
 *           attachment restored with an empty body. A dump nobody has restored
 *           is a hope, not a backup.
 *   report  one line in #main, as the backup's own identity, success or not.
 *           Silence is never success.
 *
 *   doppler run -p squareup -c prd -- node scripts/backup.mjs --verify-url <loopback url> [--no-upload] [--keep]
 *   SQUAREUP_VERIFY_URL=<loopback url> may stand in for --verify-url.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import pg from 'pg';
import { backups } from '../infra/backups-config.mjs';
import { KCV_METADATA_KEY, keyCheckValue } from './lib/backup-key.mjs';
import { applyGlobals, dumpGlobals, missingRoles, rolesCreatedIn, rolesReferencedIn } from './lib/backup-globals.mjs';
import { applyPrune, decidePrune } from './lib/backup-retention.mjs';
import { localStore, openStore } from './lib/backup-store.mjs';
import { artefactsFor, globalsKeyFor, isGlobalsKey, periodPrefixes } from './lib/backup-tiers.mjs';
import { lastLine, MAIN_ROOM, OPS_ROOM, report as post } from './lib/report.mjs';
import { connectionFor, restoreIntoSchema, tableDigests } from './lib/restore-schema.mjs';
import { ownerUrlRefusal } from './lib/backup-owner-url.mjs';
import { labelConnection } from './lib/pool-saturation.mjs';
import { claimTempDir } from './lib/tmpdir.mjs';
import { assertVerifyTarget } from './lib/verify-target.mjs';

const argv = process.argv.slice(2);
const args = new Set(argv);
// The verify's restore target (SQ-1608). Explicit, and refused unless it is a
// loopback Postgres, BEFORE anything connects or uploads: the verify drops and
// rewrites the squareup schema on its target, so a production URL here must be
// an error and not a discovery.
// --local-dir <dir> (or SQUAREUP_BACKUP_LOCAL_DIR) is the root of the local
// store (#432). With the s3 backend it is a second copy beside the bucket, as it
// was in #430. Same envelope, same key, same tier paths, so `restore --file`
// reads any of them.
const localDir = (() => { const i = argv.indexOf('--local-dir'); return i >= 0 ? (argv[i + 1] ?? '') : process.env.SQUAREUP_BACKUP_LOCAL_DIR; })();
if (localDir !== undefined && (!localDir || localDir.startsWith('--'))) fail('--local-dir needs a directory');
const store = openStore({ localDir: localDir || undefined });
// Further directories every artefact is also written to: a second volume. Unset
// means one copy. The s3 backend plus an explicit --local-dir keeps #430's mirror.
const mirrors = [
  ...(store.kind === 's3' && localDir ? [localStore(localDir)] : []),
  ...String(process.env[backups.copyDirEnvName] ?? '').split(',').map((d) => d.trim()).filter(Boolean).map(localStore),
];
const verifyUrl = (() => { const i = argv.indexOf('--verify-url'); return i >= 0 ? argv[i + 1] : process.env.SQUAREUP_VERIFY_URL; })();
if (!args.has('--no-verify')) assertVerifyTarget(verifyUrl);
const dumpUrl = process.env[backups.dumpUrlName];
const keyHex = process.env[backups.encryptionKeyName];
if (!dumpUrl) fail(`${backups.dumpUrlName} is not set`);
// Refused before anything connects (#309): the owner connection on the
// transaction pool is how the 2026-09-24 outage happened, and a backup that
// cannot run is a louder, safer failure than one that takes the app down.
const poolRefusal = ownerUrlRefusal(dumpUrl);
if (poolRefusal) fail(`${backups.dumpUrlName} ${poolRefusal}`);
if (!keyHex || keyHex.length !== 64) fail(`${backups.encryptionKeyName} must be 32 bytes hex`);

const startedAt = new Date();
const stamp = startedAt.toISOString().slice(0, 19).replace(/[:T]/g, '-');
const day = startedAt.toISOString().slice(0, 10);
// Registered by claimTempDir, so a killed run (SIGINT/SIGTERM, or the process
// dying before this reaches its own finally) still has its dir swept rather
// than left on the runner's disk (#292).
const { dir: work, release: releaseWork } = claimTempDir('squareup-backup-');
const report = [];

/**
 * Whether an artefact reached the bucket (#254).
 *
 * The 17:30 run on 2026-09-19 dumped, packed and uploaded, then died 55 seconds
 * later on the verify connection, and reported `backup FAILED`. An operator
 * reading that concluded the hour had no backup. It had one. Those are different
 * severities: no artefact breaches the RPO, an unverified artefact is a
 * restorable file nobody has proven restorable, and a report that spells them
 * the same way trains people to read the worse one as the lesser.
 */
let artefactWritten = false;
/**
 * And whether its roles artefact followed it (#193).
 *
 * A third severity, for the same reason #254 needed a second one. A data object
 * in the bucket with no globals beside it restores into tables the application
 * cannot read, so it is neither "no backup" nor "a backup nobody has verified",
 * and spelling it as either of those tells an operator the wrong thing on the
 * day they are reading this in a hurry.
 */
let globalsWritten = false;
let mirrorFailed = null;
const say = (m) => { console.log(m); report.push(m); };

try {
  // ---- dump ------------------------------------------------------------------
  // The dump and the row counts it will be verified against MUST see the same
  // data. On a live system they otherwise cannot: the first run of this job
  // failed verification with actors prod=102 restored=128, because a CI probe
  // was creating and deleting throwaway actors while the dump ran, and the
  // count was taken afterwards. So: open a repeatable-read transaction, export
  // its snapshot, count every table inside it, and hand the same snapshot to
  // pg_dump. Both then describe one instant, and a mismatch means a real defect
  // rather than the database having moved.
  const snap = new pg.Client(connectionFor(dumpUrl).clientConfig);
  await snap.connect();
  // Named so the pool alarm can say WHICH owner-mode job is holding slots
  // (#310). On the role alone this connection, a migration, a restore drill and
  // a person at a psql prompt are all `postgres`, and "the pool is full,
  // postgres has it" is the line that sends somebody to read four sets of logs.
  // Measured: the pooler overwrites a connect-time application_name and keeps an
  // explicit SET, so this cannot be a field in the client config.
  await labelConnection(snap, 'squareup-backup-dump');
  await snap.query('begin isolation level repeatable read');
  const { rows: [{ pg_export_snapshot: snapshotId }] } = await snap.query('select pg_export_snapshot()');
  const { rows: tableRows } = await snap.query(
    `select tablename from pg_tables where schemaname = 'squareup' order by tablename`);
  const expected = {};
  for (const { tablename } of tableRows) {
    const { rows: [{ n }] } = await snap.query(`select count(*)::bigint as n from squareup.${tablename}`);
    expected[tablename] = Number(n);
  }
  // Counts alone cannot see value-level loss, and the value most at risk is the
  // one they are blindest to: attachments.data is bytea, so a restore that
  // returned every attachment row with an empty body would match on every
  // count. Digest the same snapshot and compare that as well (SQ-342).
  const expectedDigests = await tableDigests(snap, 'squareup');

  const url = new URL(dumpUrl);
  const dumpPath = join(work, 'squareup.sql');
  // --schema=squareup, and ONLY that schema, is a decision rather than an
  // oversight (#193 item 3). `public` in this same database is the CRM, and it
  // has its own verified nightly full-database image outside this repo
  // (com.redeye.crm-full-backup, ETAIROS_CRM#385), so dumping it here would
  // write a second copy of it twenty-four times a day. The platform schemas
  // (auth, storage, realtime, vault, extensions) are Supabase-managed and
  // deliberately absent: they conflict on a restore back into Supabase and fail
  // on a restore into vanilla Postgres, and keeping them out is what makes this
  // artefact portable off the provider. docs/BACKUPS.md carries the whole
  // reasoning; scripts/backup-globals-check.mjs refuses a widening of this list
  // so nobody "fixes" it later by dumping everything.
  //
  // --no-privileges is GONE (#193 item 2). It produced tables that exist and an
  // application that cannot read them: every GRANT to squareup_app, and the
  // three `alter default privileges` statements docs/BACKUPS.md claimed would
  // carry the app role's grants through a restore, were being stripped out.
  // --no-owner stays: ownership belongs to the target cluster, and every restore
  // path here runs as the owner.
  const r = spawnSync('pg_dump', [
    '--schema=squareup', '--no-owner', '--format=plain',
    `--snapshot=${snapshotId}`,
    '--file', dumpPath, `${url.toString()}${url.search ? '&' : '?'}sslmode=require`,
  ], { stdio: ['ignore', 'inherit', 'pipe'] });
  // The snapshot only has to outlive pg_dump's startup; release it as soon as
  // the dump has finished so a long verify does not hold a transaction open.
  await snap.query('commit').catch(() => {});
  await snap.end();
  if (r.status !== 0) fail(`pg_dump failed: ${r.stderr?.toString().slice(0, 500)}`);
  const plain = readFileSync(dumpPath);
  say(`dump: ${(plain.length / 1024 / 1024).toFixed(1)} MB plain SQL, ${Object.keys(expected).length} tables, snapshot ${snapshotId}`);

  // ---- globals ---------------------------------------------------------------
  // Roles live outside every database, so pg_dump cannot see them and the dump
  // above can only name them. Dumped separately and uploaded beside the data
  // artefact, because a restore has to apply them FIRST, and because folding
  // them into the data artefact would mean the hourly verify ran CREATE ROLE and
  // cluster-wide GRANT against the live database.
  const globalsSql = dumpGlobals(dumpUrl);
  const created = rolesCreatedIn(globalsSql);
  const referenced = await rolesReferencedIn(dumpPath);
  // THE ASSERTION #193 WAS MISSING. The pair of artefacts is self-consistent or
  // this is not a backup: a dump whose grants name a role nothing in the bucket
  // creates restores into `role "squareup_app" does not exist` on the one day it
  // is needed. Checked on the artefact, hourly, with no restore and no database,
  // so the runs that skip the restore-verify (#308) still check it.
  const orphans = missingRoles(referenced, created);
  if (orphans.length) {
    fail(`the dump grants privileges to ${orphans.length} role(s) the globals artefact does not create: ${orphans.join(', ')}`);
  }
  say(`globals: ${(globalsSql.length / 1024).toFixed(1)} KB, ${created.size} roles, no passwords; `
    + `the dump's privileges name ${[...referenced].sort().join(', ')} and every one of them is in there`);

  // ---- pack ------------------------------------------------------------------
  const gz = gzipSync(plain, { level: 9 });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const enc = Buffer.concat([iv, cipher.update(gz), cipher.final(), cipher.getAuthTag()]);
  const sha = createHash('sha256').update(enc).digest('hex');
  say(`pack: ${(gz.length / 1024 / 1024).toFixed(1)} MB gzip, ${(enc.length / 1024 / 1024).toFixed(1)} MB encrypted, sha256 ${sha.slice(0, 12)}…`);

  // Same envelope for the globals: gzip, then AES-256-GCM with its own random
  // IV. Its own IV and not a shared one, because reusing an IV under one key is
  // how GCM stops being confidential.
  const globalsGz = gzipSync(Buffer.from(globalsSql, 'utf8'), { level: 9 });
  const globalsIv = randomBytes(12);
  const globalsCipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), globalsIv);
  const globalsEnc = Buffer.concat([globalsIv, globalsCipher.update(globalsGz), globalsCipher.final(), globalsCipher.getAuthTag()]);
  const globalsSha = createHash('sha256').update(globalsEnc).digest('hex');

  // ---- upload ----------------------------------------------------------------
  // The job is hourly. Which further artefacts this run writes is decided by
  // whether the day and the month already have one, not by the clock: GitHub's
  // scheduler drifts and sometimes skips a slot, and a rule of the form "the
  // 08:00 run writes the daily one" silently loses the whole day when the 08:00
  // run lands at 09:05. "Write it if the period has none yet" repairs itself.
  let hasDailyToday = false;
  let hasMonthlyThisMonth = false;
  if (!args.has('--no-upload')) {
    const periods = periodPrefixes(startedAt, backups.prefixes);
    // "Does this period have an artefact yet" must mean a DATA artefact. A
    // period now holds two objects, and a run that uploaded the globals and then
    // died would otherwise make the next run believe the day was covered, which
    // is the permanent hole in the history the self-healing rule exists to
    // prevent. MaxKeys is small rather than 1 for the same reason: one object
    // under the prefix is no longer an answer.
    const seen = async (Prefix) => {
      return (await store.list(Prefix)).some((o) => !isGlobalsKey(o.key));
    };
    hasDailyToday = await seen(periods.daily);
    hasMonthlyThisMonth = await seen(periods.monthly);
  }
  const artefacts = artefactsFor({ now: startedAt, hasDailyToday, hasMonthlyThisMonth, prefixes: backups.prefixes });
  const keys = artefacts.map((a) => a.key);
  // Which key opened this artefact, as a public fingerprint. Without it a
  // rotated key leaves the bucket holding artefacts under two keys with nothing
  // saying which is which, and the only symptom is an opaque GCM failure.
  const kcv = keyCheckValue(keyHex);
  if (!args.has('--no-upload')) {
    // A mirror failing must not read as "no artefact": the primary copy is
    // already durable, so it is recorded and reported as its own condition.
    const mirror = async (key, body, meta) => {
      for (const m of mirrors) {
        try { m.put(key, body, meta); } catch (e) { mirrorFailed ??= `${m.describe()}: ${e.message}`; }
      }
    };
    for (const { tier, key: Key, why } of artefacts) {
      const dataMeta = { sha256: sha, 'plain-bytes': String(plain.length), 'squareup-day': day, [KCV_METADATA_KEY]: kcv };
      await store.put(Key, enc, dataMeta);
      say(`upload: ${store.describe(Key)}  (${tier}: ${why})`);
      artefactWritten = true;
      await mirror(Key, enc, dataMeta);
      // The data object first, then its globals sibling, and never the other way
      // round: the period check above reads data objects, so a half-finished run
      // must leave the period still looking uncovered.
      const globalsKey = globalsKeyFor(Key);
      const globalsMeta = {
        sha256: globalsSha, 'plain-bytes': String(Buffer.byteLength(globalsSql)), 'squareup-day': day,
        roles: String(created.size), [KCV_METADATA_KEY]: kcv,
      };
      await store.put(globalsKey, globalsEnc, globalsMeta);
      say(`upload: ${store.describe(globalsKey)}  (${tier} globals: ${created.size} roles, restore this FIRST)`);
      globalsWritten = true;
      await mirror(globalsKey, globalsEnc, globalsMeta);
    }
    for (const m of mirrors) say(`copy: ${m.describe()}${mirrorFailed ? '  FAILED, see the failure line' : ''}`);
    if (mirrorFailed) fail(`the second copy could not be written, ${mirrorFailed}`);
  } else {
    say(`upload: skipped (--no-upload); would have written ${keys.flatMap((k) => [k, globalsKeyFor(k)]).join(', ')}`);
  }
  say(`key: backup key check value ${kcv} (public; compare against the copy in custody)`);

  // ---- verify ----------------------------------------------------------------
  // The restore goes to a throwaway Postgres on THIS machine (SQ-1608), started
  // by scripts/pg-scratch.sh and destroyed by it, never the production database.
  // The previous design restored a second full copy of the squareup schema into
  // the live database; at the free-tier ceiling that wedged the project three
  // times in 24 hours (#192, #308) and the hourly run went --no-verify. Nothing
  // below writes to production any more, so there is no scratch schema to sweep,
  // no headroom to measure and nothing to drop on a failed or cancelled run:
  // the target is deleted wholesale by the workflow's always() stop step.
  if (args.has('--no-verify')) {
    say(`verify: SKIPPED (--no-verify): the restore proof for this run is not being made`);
    await tell(`backup ok, UNVERIFIED BY REQUEST (--no-verify): ${stamp}, ${(enc.length / 1024 / 1024).toFixed(1)} MB encrypted, `
      + `${Object.keys(expected).length} tables dumped with their grants, ${created.size} roles beside them, key ${kcv}, `
      + `wrote ${artefacts.map((a) => a.tier).join('+')}: ${keys.join(' ')}`, true);
    say(`done in ${((Date.now() - startedAt.getTime()) / 1000).toFixed(0)}s`);
  } else {
  // Asserted again at the point of use. The startup check is the early refusal;
  // this is the one next to the `drop schema` it protects.
  assertVerifyTarget(verifyUrl);

  // Roles first, exactly as a real recovery does (#193): the dump carries GRANTs
  // to squareup_app and a fresh cluster has no such role. Applied from the
  // globals artefact built above, so the pair is verified together.
  const roles = await applyGlobals({ dumpUrl: verifyUrl, encrypted: globalsEnc, keyHex });
  if (roles.missing.length) fail(`verify FAILED, the globals artefact did not create ${roles.missing.join(', ')} on the scratch instance`);
  say(`verify: ${roles.present.length} of ${roles.created.length} roles applied to the scratch instance`);

  // Restore the encrypted artefact, not the in-memory plain text: the thing
  // being verified is what would actually be used in a restore. Into `squareup`
  // itself, as a recovery would, so the grants and the schema are the real ones.
  const counts = await restoreIntoSchema({ dumpUrl: verifyUrl, encrypted: enc, keyHex, schema: 'squareup' });
  const db = new pg.Client(connectionFor(verifyUrl).clientConfig);
  await db.connect();
  const mismatched = [];
  let tables = 0;
  for (const [table, atSnapshot] of Object.entries(expected)) {
    tables++;
    const restored = counts[table];
    if (restored === undefined) mismatched.push(`${table} missing from restore`);
    else if (restored !== atSnapshot) mismatched.push(`${table} snapshot=${atSnapshot} restored=${restored}`);
  }
  for (const table of Object.keys(counts)) if (!(table in expected)) mismatched.push(`${table} restored but not in snapshot`);

  // The counts agreeing is necessary and not sufficient. Compare content too,
  // so an attachment restored as an empty bytea is a failure rather than a row.
  const restoredDigests = await tableDigests(db, 'squareup');
  let attachmentsChecked = false;
  for (const [table, want] of Object.entries(expectedDigests)) {
    const got = restoredDigests[table];
    if (got === undefined) mismatched.push(`${table} has no restored digest`);
    else if (got !== want) mismatched.push(`${table} content differs (snapshot ${want.slice(0, 8)} restored ${got.slice(0, 8)})`);
    else if (table === 'attachments') attachmentsChecked = true;
  }
  // "Nothing found" and "nothing looked" print the same. attachments.data is
  // the reason this comparison exists, so its absence is a failure, not a pass.
  if (!attachmentsChecked && !mismatched.length) mismatched.push('attachments was never content-compared');

  await db.end();
  if (mismatched.length) fail(`verify FAILED, ${mismatched.length} table(s) differ: ${mismatched.slice(0, 5).join('; ')}`);
  say(`verify: restored ${tables} tables into a throwaway local Postgres, every row count AND content digest matches the dump snapshot `
    + `(attachments included, ${expected.attachments ?? 0} rows of bytea)`);

  await tell(`backup ok: ${stamp}, ${(enc.length / 1024 / 1024).toFixed(1)} MB encrypted, `
    + `${tables} tables verified by restore including content digests, ${created.size} roles beside them, key ${kcv}, `
    + `wrote ${artefacts.map((a) => a.tier).join('+')}: ${keys.join(' ')}`, true);
  await pruneAfterVerify();
  say(`done in ${((Date.now() - startedAt.getTime()) / 1000).toFixed(0)}s`);
  }
} catch (err) {
  // Say WHICH failure this is. An artefact in the bucket that nobody verified is
  // not the same event as an hour with nothing to restore from, and the previous
  // wording made them identical (#254).
  const where = store.kind === 's3' ? 'the bucket' : 'the local store';
  const what = !artefactWritten
    ? 'backup FAILED, NO ARTEFACT WRITTEN'
    : mirrorFailed
      ? `backup INCOMPLETE (the artefact IS in ${where}; the SECOND COPY failed, so there is one copy, not two)`
    : globalsWritten
      ? `backup UNVERIFIED (the artefact IS in ${where}; the verify stage failed)`
      : `backup INCOMPLETE (the data artefact IS in ${where}; its roles artefact is NOT, '
        + 'so restoring it alone comes up with no roles and no grants)`;
  await tell(`${what}: ${String(err.message ?? err).slice(0, 300)}`, false);
  throw err;
} finally {
  releaseWork({ keep: args.has('--keep') });
}

function fail(msg) { throw new Error(msg); }

/**
 * Prune the local stores, and only after the verify stage PASSED (#432). S3
 * expires by lifecycle; a directory does not, so this is the lifecycle. The
 * decision is pure (scripts/lib/backup-retention.mjs) and refuses to delete
 * anything for an unverified run. A prune failure is logged, never fatal: the
 * backup is already good, and a disk that will not delete is a thing to see in
 * the log, not a reason to report the artefact as missing.
 */
async function pruneAfterVerify() {
  for (const st of [store, ...mirrors]) {
    if (typeof st.delete !== 'function' || args.has('--no-upload')) continue;
    try {
      const entries = [];
      for (const p of Object.values(backups.prefixes)) entries.push(...await st.list(p));
      const decision = decidePrune({ entries, now: new Date(), prefixes: backups.prefixes, retentionDays: backups.retentionDays, verified: true });
      const n = await applyPrune(st, decision);
      say(`prune: ${st.describe()}: removed ${n} expired artefact(s), kept ${decision.kept}`);
    } catch (e) {
      say(`prune: ${st.describe()}: FAILED (${e.message}); the backup itself is fine`);
    }
  }
}

/**
 * Report one run (#244).
 *
 * EVERY run goes to #ops: that room is the record, and a per-run line is what
 * makes "when did this last succeed" answerable by reading rather than guessing.
 *
 * #main gets a CHANGE and nothing else. 116 of the last 120 messages there were
 * these lines, so the one that mattered, a FAILED at 17:38, arrived in a stream
 * nobody was reading. A change is a transition: ok after a failure, or a failure
 * after an ok. A second consecutive failure is not a change, and saying it again
 * every hour is how the previous line stopped being read.
 *
 * The previous state is read back out of #ops rather than kept in a file,
 * because the room is already the record and a marker would be a second thing to
 * keep in step. When it cannot be read, `prev` is null and the post goes to
 * #main unconditionally: a duplicate line is noise, a missed transition is the
 * outage nobody heard about.
 *
 * NOTE WHAT THIS CANNOT DO. A run that never happens reports neither state, so
 * none of this notices a backup that stopped. That is scripts/board-hygiene.mjs,
 * which reads the age of the newest artefact in the bucket on its own schedule.
 * A job cannot alarm about not running.
 */
async function tell(text, ok) {
  const key = process.env[backups.reporterKeyName];
  if (!key) { console.error('[backup] no reporter key, not posting'); return; }

  await post(key, OPS_ROOM, text);

  const prev = await lastLine(key, OPS_ROOM, 'backup ');
  const wasOk = prev === null ? null : prev.startsWith('backup ok');
  if (wasOk !== null && wasOk === ok) return;   // same state as last time: not a change
  const lead = ok ? 'backup recovered' : 'backup FAILED';
  await post(key, MAIN_ROOM, `${lead}. ${text} (routine runs are in #ops)`);
}
