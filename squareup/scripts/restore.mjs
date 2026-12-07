#!/usr/bin/env node
/**
 * Restore a SquareUP backup. The runbook is docs/BACKUPS.md; read it first.
 *
 *   secrets run redeye_squareup -- node scripts/restore.mjs <store-key | latest | file> --into <schema>
 *
 * `--into squareup` replaces production (it drops the schema first, so stop the
 * app or accept a minute of errors). `--into squareup_restore_x` restores beside
 * it, which is the safe default for looking before you leap.
 *
 * `--roles <key-or-file>` applies the artefact's roles-and-grants sibling first
 * (#193). Needed when the target cluster does not already have the roles the
 * dump grants to, which means every restore onto a fresh Postgres and no restore
 * onto this database. It is explicit and never automatic, because roles are
 * cluster-wide: applying them is the one part of a restore that reaches outside
 * the schema being restored.
 */
import { existsSync, readFileSync } from 'node:fs';
import { backups } from '../infra/backups-config.mjs';
import { applyGlobals } from './lib/backup-globals.mjs';
import { decryptFailureAdvice } from './lib/backup-key.mjs';
import { newestAcrossTiers, openStore } from './lib/backup-store.mjs';
import { globalsKeyFor, isBucketKey } from './lib/backup-tiers.mjs';
import { restoreIntoSchema } from './lib/restore-schema.mjs';

const [srcArg, ...rest] = process.argv.slice(2);
// The store the artefacts live in: the local directory by default, the bucket
// with SQUAREUP_BACKUP_BACKEND=s3 (#432). SQUAREUP_BACKUP_LOCAL_DIR points at a
// copy of it elsewhere, such as a disc or a second volume.
const store = openStore();
// `latest` is the newest data artefact in the store, any tier.
let src = srcArg;
if (srcArg === 'latest') {
  const newest = await newestAcrossTiers(store);
  if (!newest) { console.error(`no artefacts in ${store.describe()}`); process.exit(1); }
  src = newest.key;
  console.log(`latest: ${store.describe(src)} (${newest.lastModified.toISOString()})`);
}
const intoIdx = rest.indexOf('--into');
const schema = intoIdx >= 0 ? rest[intoIdx + 1] : null;
const rolesIdx = rest.indexOf('--roles');
const rolesSrc = rolesIdx >= 0 ? rest[rolesIdx + 1] : null;
if (!src || !schema) {
  console.error('usage: restore.mjs <store key | latest | local file> --into <schema> [--roles <store key | local file>]');
  process.exit(2);
}
if (schema === 'squareup' && !rest.includes('--yes-replace-production')) {
  console.error('refusing to replace the live schema without --yes-replace-production');
  process.exit(2);
}

// Which sources are store keys is derived from the configured prefixes. It
// used to be the literal `daily/ || monthly/`, which meant the hourly tier
// added in SQ-342 would have been read as a filename and failed with ENOENT.
async function load(source) {
  if (!isBucketKey(source, backups.prefixes)) return { encrypted: readFileSync(source), kcv: null };
  let got;
  try { got = await store.get(source); } catch (e) {
    // A local file that happens to start with a tier name still works as a file.
    if (e.code === 'NOT_FOUND' && existsSync(source)) return { encrypted: readFileSync(source), kcv: null };
    throw e;
  }
  console.log(`fetched ${store.describe(source)} (${(got.body.length / 1024 / 1024).toFixed(1)} MB)`
    + `${got.kcv ? `, written under key ${got.kcv}` : ''}`);
  return { encrypted: got.body, kcv: got.kcv };
}

const { encrypted, kcv: artefactKcv } = await load(src);
const keyHex = process.env[backups.encryptionKeyName];

// ---- roles first, when asked -----------------------------------------------
// Before the data, because the data carries GRANT statements naming these roles
// and the restore runs with ON_ERROR_STOP: the first grant to a role the target
// has never heard of ends the whole thing.
if (rolesSrc) {
  const { encrypted: globalsEnc } = await load(rolesSrc);
  const globals = await applyGlobals({ dumpUrl: process.env[backups.dumpUrlName], encrypted: globalsEnc, keyHex });
  console.log(`roles: ${globals.present.length} of ${globals.created.length} present after applying ${rolesSrc}`);
  // Not fatal. A cluster dump always has statements a live cluster refuses, and
  // a target where the operator is not superuser cannot create a SUPERUSER role
  // at all. What matters is whether the roles the DATA needs arrived, which the
  // restore below answers for certain by succeeding or failing on its grants.
  if (globals.missing.length) {
    console.log(`roles: NOT created: ${globals.missing.join(', ')}`);
    console.log(`roles: psql said: ${globals.notices.trim().split('\n').slice(0, 8).join(' | ').slice(0, 600)}`);
  }
}

let counts;
try {
  counts = await restoreIntoSchema({ dumpUrl: process.env[backups.dumpUrlName], encrypted, keyHex, schema });
} catch (err) {
  // AES-GCM fails identically for a wrong key and a damaged artefact, and says
  // neither. If the artefact recorded which key wrote it, that is knowable.
  if (/unable to authenticate|Unsupported state/i.test(String(err?.message ?? err))) {
    console.error(`\nrestore could not open the artefact: ${decryptFailureAdvice(artefactKcv, keyHex)}`);
    process.exit(3);
  }
  // The dump carries its privileges since #193, so a target cluster without the
  // roles fails on a GRANT rather than on anything to do with the artefact. Say
  // which flag fixes it instead of leaving a psql error to be interpreted.
  const role = /role "([^"]+)" does not exist/.exec(String(err?.message ?? err));
  if (role) {
    console.error(`\nrestore stopped on a grant to the role ${role[1]}, which this cluster does not have.`);
    console.error(`Apply the artefact's roles sibling first: --roles ${isBucketKey(src, backups.prefixes) ? globalsKeyFor(src) : '<the .roles.sql.gz.enc file>'}`);
    process.exit(4);
  }
  throw err;
}
console.log(`restored into ${schema}:`);
for (const [t, n] of Object.entries(counts)) console.log(`  ${t.padEnd(24)} ${n}`);
