#!/usr/bin/env node
/**
 * The fresh-instance restore drill (SQ-342 / #90 item 2).
 *
 * The backup job's verify restores into a scratch schema on the LIVE database.
 * That proves the artefact is readable; it does not prove the provider-death path,
 * because it never leaves the provider. If Supabase were gone tomorrow, the
 * step that has never been executed is the one that would matter.
 *
 * So this restores the latest artefact into a Postgres that did not exist a
 * minute ago, on different hardware, with nothing of SquareUP's in it, and then
 * asks whether what came back is the system:
 *
 *   1. every table present and populated
 *   2. content digests recomputed on the new instance
 *   3. attachment BYTES intact: octet_length(data) must equal the recorded
 *      size_bytes on every row. Row counts cannot see an empty bytea, and
 *      attachments are the only part of SquareUP that is not text.
 *   4. the app role exists and can read and write what came back. Tables the
 *      application cannot touch are not a restored system, and until #193 the
 *      artefact carried neither the roles nor one grant, so this drill passed
 *      for weeks on a restore nothing could have been served from.
 *   5. the migration runner is idempotent against the restored schema, so the
 *      app can be brought up on it without a hand-repair
 *
 * and reports the measured wall clock, which is the RTO. The number belongs in
 * docs/BACKUPS.md rather than in anyone's memory.
 *
 * The caller supplies the fresh instance; this script never creates or touches
 * one it was not given, and refuses a URL that looks like production.
 *
 *   node scripts/restore-drill.mjs --url postgres://...?sslmode=disable [--key daily/...]
 *   node scripts/restore-drill.mjs --url ... --file ./artefact.sql.gz.enc   # offline media
 *
 * The roles artefact beside the one it picks is applied first, and is not
 * optional: the dump has carried its GRANT statements since #193, so a fresh
 * instance stops on the first grant without it. --roles-file names one on
 * offline media, --allow-no-roles is for rehearsing against an artefact from
 * before that change on purpose.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { newestAcrossTiers, openStore } from './lib/backup-store.mjs';
import pg from 'pg';
import { backups } from '../infra/backups-config.mjs';
import { applyGlobals } from './lib/backup-globals.mjs';
import { decryptFailureAdvice } from './lib/backup-key.mjs';
import { ARTEFACT_SUFFIX, globalsKeyFor } from './lib/backup-tiers.mjs';
import { connectionFor, restoreIntoSchema, tableDigests } from './lib/restore-schema.mjs';

/**
 * The role the application connects as (db/001_init.sql), named here rather than
 * read back off the restored schema. Deriving it from whatever ACLs came back
 * would make the check circular: an artefact with no grants in it would produce
 * no role to check and pass.
 */
const APP_ROLE = 'squareup_app';

const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };

const target = arg('--url') ?? process.env.SQUAREUP_DRILL_DATABASE_URL;
if (!target) {
  console.error('usage: restore-drill.mjs --url <postgres url of a FRESH instance> [--key <store key>]');
  process.exit(2);
}

// A drill that restored over production would be the disaster it rehearses.
// The check is on the URL rather than on intent, because intent is not a guard.
const live = process.env[backups.dumpUrlName];
if (live && new URL(target).host === new URL(live).host) {
  console.error('refusing to drill against the same host as the live database');
  process.exit(2);
}

const t0 = Date.now();
const timings = [];
const phase = (name, since) => { timings.push([name, Date.now() - since]); return Date.now(); };

// Declared up here rather than beside the first check, because the roles
// artefact is checked before the restore it has to precede.
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

// ---- choose the artefact ----------------------------------------------------
// --file is the offline-media path: the encrypted artefact and the key on a
// disc in a drawer, with no AWS credentials and nothing to reach out to. It is
// also the only way to exercise this script without production access.
const localFile = arg('--file');
let mark = Date.now();
let encrypted;
let artefactKcv = null;
let key = arg('--key');

if (localFile) {
  encrypted = readFileSync(localFile);
  artefactKcv = arg('--artefact-key');
  console.log(`artefact  ${localFile}`);
  console.log(`          ${(encrypted.length / 1024 / 1024).toFixed(2)} MB from local media`
    + `${artefactKcv ? `, key ${artefactKcv}` : ', no key stamp given'}`);
} else {
  const store = openStore();
  if (!key) {
    // The newest data artefact in the store, whichever tier it is. A drill should
    // use what a real recovery would reach for, not a hand-picked artefact. The
    // roles siblings are skipped inside newestData (#193): they are written a
    // moment later, so a drill that restored 5 KB of CREATE ROLE would report
    // every table missing for a reason nobody would guess.
    const newest = await newestAcrossTiers(store);
    if (!newest) { console.error(`no artefacts in ${store.describe()}`); process.exit(1); }
    key = newest.key;
  }
  const got = await store.get(key);
  encrypted = got.body;
  artefactKcv = got.kcv;
  console.log(`artefact  ${store.describe(key)}`);
  console.log(`          ${(encrypted.length / 1024 / 1024).toFixed(2)} MB`
    + `${artefactKcv ? `, key ${artefactKcv}` : ', no key stamp (predates SQ-342)'}`);
}
mark = phase('fetch', mark);

// ---- the roles and grants, which have to go first --------------------------
// A fresh Postgres has none of SquareUP's roles, and the dump has carried its
// GRANT statements since #193, so the data restore stops on the first grant to
// squareup_app unless this has run. It is the half of the artefact that makes
// the other half usable.
const keyHex = process.env[backups.encryptionKeyName];
let globalsEnc = null;
let globalsFrom = null;
if (localFile) {
  // The sibling is the same filename with one more word in it, so offline media
  // carrying both files needs no second flag; --roles-file overrides.
  const sibling = arg('--roles-file')
    ?? (localFile.endsWith(ARTEFACT_SUFFIX) ? globalsKeyFor(localFile) : null);
  if (sibling && existsSync(sibling)) { globalsEnc = readFileSync(sibling); globalsFrom = sibling; }
} else {
  const store = openStore();
  try {
    globalsEnc = (await store.get(globalsKeyFor(key))).body;
    globalsFrom = store.describe(globalsKeyFor(key));
  } catch (err) {
    if (err?.code !== 'NOT_FOUND') throw err;
  }
}

// An artefact with no roles beside it is a finding, not a configuration. Every
// artefact written since #193 has one, and the drill picks the newest object in
// the store, so the only way here is an artefact from before the change or a
// run that died between its two uploads. --allow-no-roles is for rehearsing
// against old offline media on purpose.
const noRoles = !globalsEnc && !argv.includes('--allow-no-roles');
check('the artefact came with its roles and grants', !noRoles,
  globalsFrom ? `(${globalsFrom})` : '(nothing beside the artefact; it predates #193)');

let globals = null;
if (globalsEnc) {
  globals = await applyGlobals({ dumpUrl: target, encrypted: globalsEnc, keyHex });
  check('every role in the globals artefact exists on the fresh instance',
    globals.missing.length === 0,
    `(${globals.present.length} of ${globals.created.length}${globals.missing.length ? `, missing ${globals.missing.join(', ')}` : ''})`);
}
mark = phase('roles', mark);

// ---- restore into the fresh instance ---------------------------------------
let counts;
try {
  counts = await restoreIntoSchema({ dumpUrl: target, encrypted, keyHex, schema: 'squareup' });
} catch (err) {
  if (/unable to authenticate|Unsupported state/i.test(String(err?.message ?? err))) {
    console.error(`\ndrill could not open the artefact: ${decryptFailureAdvice(artefactKcv, keyHex)}`);
    process.exit(3);
  }
  throw err;
}
mark = phase('restore', mark);

// ---- is what came back the system? -----------------------------------------
const db = new pg.Client(connectionFor(target).clientConfig);
await db.connect();

// The tables a SquareUP with nothing in it would not have. Named explicitly:
// iterating whatever the restore produced would pass on an empty restore, which
// is the failure this is here to catch.
const MUST_HAVE_ROWS = ['actors', 'projects', 'issues', 'statuses', 'events'];
for (const t of MUST_HAVE_ROWS) {
  check(`${t} restored with rows`, (counts[t] ?? 0) > 0, `(${counts[t] ?? 0})`);
}
check('every table in the artefact came back', Object.keys(counts).length >= 15, `(${Object.keys(counts).length} tables)`);

const digests = await tableDigests(db, 'squareup');
check('every restored table has a content digest',
  Object.keys(counts).every((t) => typeof digests[t] === 'string'));

// Attachments are the only non-text data in SquareUP and the only thing a row
// count cannot vouch for. size_bytes was recorded at upload, so the artefact
// carries its own expected answer and this needs nothing from production.
const { rows: [att] } = await db.query(
  `select count(*)::int as n,
          count(*) filter (where octet_length(data) <> size_bytes)::int as wrong,
          coalesce(sum(octet_length(data)), 0)::bigint as bytes
     from squareup.attachments`);
check('every attachment body matches its recorded size',
  Number(att.wrong) === 0,
  `(${att.n} attachments, ${(Number(att.bytes) / 1024).toFixed(0)} KB, ${att.wrong} wrong)`);
// With no attachments the comparison above is vacuously true, so a restore that
// lost every attachment would pass the one check written to catch exactly that.
// "Nothing wrong" and "nothing looked at" must not print the same. Production
// has attachments, so zero is a finding; an instance that genuinely has none
// says so on the command line rather than by being quiet.
const noBytea = Number(att.n) === 0 && !argv.includes('--allow-no-attachments');
check('the drill actually exercised bytea recovery', !noBytea,
  noBytea
    ? '(no attachments came back; pass --allow-no-attachments if this instance truly has none)'
    : `(${att.n} bodies read back)`);

// The point of #193: a restore that produces tables the application cannot read
// is not a restore. Asked of the restored instance as the app role, about a real
// table, so it answers the question an operator actually has rather than
// reporting that some ACL text was present in the file.
const { rows: [{ n: appRoleThere }] } = await db.query(
  'select count(*)::int as n from pg_roles where rolname = $1', [APP_ROLE]);
check(`${APP_ROLE} exists on the fresh instance`, appRoleThere > 0);
let acl = null;
if (appRoleThere > 0) {
  // has_*_privilege errors on a role that does not exist, hence the guard above.
  const { rows: [g] } = await db.query(
    `select has_schema_privilege($1, 'squareup', 'usage')        as usage,
            has_table_privilege($1, 'squareup.issues', 'select') as can_read,
            has_table_privilege($1, 'squareup.issues', 'insert') as can_write`, [APP_ROLE]);
  acl = g;
}
check(`${APP_ROLE} can read and write the restored schema`,
  Boolean(acl?.usage && acl?.can_read && acl?.can_write),
  acl
    ? `(usage ${acl.usage}, select ${acl.can_read}, insert ${acl.can_write} on squareup.issues)`
    : '(no app role to ask)');
await db.end();
mark = phase('verify', mark);

// ---- can the app be brought up on it? --------------------------------------
// The migration runner is what a real recovery runs next, and it is declared
// idempotent. Running it here is the only place that claim is tested against a
// restored schema rather than a migrated one.
try {
  execFileSync(process.execPath, ['scripts/migrate.mjs'], {
    env: { ...process.env, SQUAREUP_MIGRATION_URL: target, SQUAREUP_DATABASE_URL: target },
    stdio: 'pipe',
  });
  check('db:migrate is idempotent against the restored schema', true);
} catch (e) {
  check('db:migrate is idempotent against the restored schema', false,
    String(e.stderr ?? e.message).slice(0, 300));
}
phase('migrate', mark);

// ---- the number ------------------------------------------------------------
const total = ((Date.now() - t0) / 1000).toFixed(1);
console.log('');
for (const [name, ms] of timings) console.log(`  ${name.padEnd(10)} ${(ms / 1000).toFixed(1)}s`);
console.log(`  ${'TOTAL'.padEnd(10)} ${total}s  <- measured RTO for the database, from artefact to migrated schema`);
console.log(failures
  ? `\nrestore-drill: ${failures} check(s) FAILED against the fresh instance`
  : `\nrestore-drill: the artefact rebuilt SquareUP on an instance that had nothing, in ${total}s`);
process.exit(failures ? 1 : 0);
