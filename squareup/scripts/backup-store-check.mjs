#!/usr/bin/env node
/**
 * The backup store, asserted without AWS, a database or node_modules (#432).
 *
 * The local backend is now where the only copy lives, so every property that
 * made the bucket trustworthy has to hold on a directory: a killed write must
 * not leave a truncated file under a real name, nothing is readable by other
 * users, the key check value survives, the newest artefact is found the way a
 * real recovery would find it, and an unreadable root is not an empty one.
 *
 *   node scripts/backup-store-check.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { claimTempDir } from './lib/tmpdir.mjs';
import { join } from 'node:path';
import { backups } from '../infra/backups-config.mjs';
import { KCV_METADATA_KEY } from './lib/backup-key.mjs';
import { assertSafeKey, localStore, newestAcrossTiers, newestData, openStore, s3Store } from './lib/backup-store.mjs';

let bad = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`); if (!ok) bad++; };

const { dir: root, release } = claimTempDir('sq-store-');
const store = localStore(root);
const key = 'hourly/2026-11-24-03-27-00.sql.gz.enc';
const body = Buffer.from('ciphertext-bytes');
const meta = { sha256: 'abc123', 'plain-bytes': '10', 'squareup-day': '2026-11-24', [KCV_METADATA_KEY]: 'deadbeef' };

// ---- write ------------------------------------------------------------------
store.put(key, body, meta);
const dir = join(root, 'hourly');
check('a put is listed under its tier', (await store.list('hourly/')).map((e) => e.key).join() === key);
check('the bytes read back identical', store.get(key).body.equals(body));
check('the key check value survives the round trip', store.get(key).kcv === 'deadbeef');
check('the artefact is mode 0600', (statSync(join(root, key)).mode & 0o777) === 0o600);
check('the tier directory is not world readable', (statSync(dir).mode & 0o077) === 0);
check('no temp file is left behind', readdirSync(dir).every((n) => !n.endsWith('.part')), readdirSync(dir).join(' '));
check('the sha256 sidecar is written and is not listed as an artefact',
  readFileSync(join(root, `${key}.sha256`), 'utf8') === 'abc123  2026-11-24-03-27-00.sql.gz.enc\n'
  && (await store.list('hourly/')).length === 1);

// A write that dies after the temp file and before the rename leaves a .part
// file. It must not be listed, and must not be mistaken for an artefact.
writeFileSync(join(dir, '2026-11-24-04-27-00.sql.gz.enc.999.part'), 'partial');
check('a half-written .part file is not an artefact', (await store.list('hourly/')).length === 1);

// Overwrite keeps the old bytes until the rename: a put of the same key replaces atomically.
store.put(key, Buffer.from('v2'), meta);
check('a second put of the same key replaces it', store.get(key).body.toString() === 'v2');

// ---- list by period prefix (the #254 "does today have one" question) ---------
store.put('daily/2026-11-24-08-30-00.sql.gz.enc', body, meta);
store.put('daily/2026-11-24-08-30-00.roles.sql.gz.enc', body, meta);
check('a period prefix finds that day, data and roles',
  (await store.list('daily/2026-11-24')).length === 2);
check('a period prefix does not match another day', (await store.list('daily/2026-11-25')).length === 0);
check('a tier directory that does not exist yet is an empty tier, not an error', (await store.list('monthly/')).length === 0);

// ---- unreadable root is not an empty root -----------------------------------
let threw = false;
try { await localStore(join(root, 'nope')).list('hourly/'); } catch { threw = true; }
check('a missing root THROWS rather than listing as empty', threw);

// ---- not found, and key safety ----------------------------------------------
let code = null;
try { store.get('daily/none.sql.gz.enc'); } catch (e) { code = e.code; }
check('a missing key is NOT_FOUND', code === 'NOT_FOUND');
for (const bad_ of ['../etc/passwd', '/etc/passwd', 'hourly/../../x']) {
  let refused = false;
  try { assertSafeKey(bad_); } catch { refused = true; }
  check(`unsafe key refused: ${bad_}`, refused);
}

// ---- delete removes the sidecars with it ------------------------------------
store.delete('daily/2026-11-24-08-30-00.roles.sql.gz.enc');
check('delete removes the artefact and its sidecars',
  readdirSync(join(root, 'daily')).every((n) => !n.includes('roles')));
store.delete('daily/never-existed.sql.gz.enc');
check('deleting what is not there is not an error', true);

// ---- newest artefact, any tier ----------------------------------------------
const at = (rel, hoursAgo) => { const t = new Date(Date.now() - hoursAgo * 3_600_000); utimesSync(join(root, rel), t, t); };
store.put('monthly/2026-11.sql.gz.enc', body, meta);
store.put('monthly/2026-11.roles.sql.gz.enc', body, meta);
at(key, 30); at('daily/2026-11-24-08-30-00.sql.gz.enc', 5); at('monthly/2026-11.sql.gz.enc', 100);
at('monthly/2026-11.roles.sql.gz.enc', 0.01);   // newest object overall, but it is a roles object
const newest = await newestAcrossTiers(store);
check('restore/drill pick the newest DATA artefact across tiers', newest?.key === 'daily/2026-11-24-08-30-00.sql.gz.enc', `(got ${newest?.key})`);
check('a roles object is never the newest', !newest.key.includes('.roles.'));
check('an empty store has no newest', newestData([]) === null);
check('equal times break on key, so listing order cannot change the answer',
  newestData([{ key: 'a.sql.gz.enc', lastModified: new Date(1) }, { key: 'b.sql.gz.enc', lastModified: new Date(1) }]).key
  === newestData([{ key: 'b.sql.gz.enc', lastModified: new Date(1) }, { key: 'a.sql.gz.enc', lastModified: new Date(1) }]).key);

// ---- backend selection -------------------------------------------------------
check('the default backend is local', openStore({ env: {} }).kind === 'local' && backups.backend === 'local');
check('SQUAREUP_BACKUP_BACKEND=s3 selects the bucket', openStore({ env: { [backups.backendEnvName]: 's3' } }).kind === 's3');
check('the local root comes from env', openStore({ env: { [backups.localDirEnvName]: root } }).root === root);
let refusedBackend = false;
try { openStore({ env: { [backups.backendEnvName]: 'gcs' } }); } catch { refusedBackend = true; }
check('an unknown backend is refused, not defaulted', refusedBackend);

// ---- the S3 backend pages (injected client, no SDK call is made) -------------
const pages = [
  { Contents: [{ Key: 'hourly/a.sql.gz.enc', LastModified: new Date(1) }], IsTruncated: true, NextContinuationToken: 't1' },
  { Contents: [{ Key: 'hourly/b.sql.gz.enc', LastModified: new Date(2) }], IsTruncated: false },
];
let n = 0;
try {
  const listed = await s3Store({ send: async () => pages[n++] }, { ListObjectsV2Command: function Cmd(i) { return i; } }).list('hourly/');
  check('the s3 backend reads every page, not just the first', n === 2 && listed.length === 2);
} catch (e) {
  check('the s3 backend reads every page, not just the first', false, e.message);
}

// ---- it runs as a real process too: no node_modules needed -------------------
const out = execFileSync(process.execPath, ['--input-type=module', '-e',
  `import { localStore } from './scripts/lib/backup-store.mjs'; console.log((await localStore(process.argv[1]).list('hourly/')).length)`, root],
{ cwd: join(import.meta.dirname, '..') }).toString().trim();
check('the store imports and lists with no AWS SDK loaded', out === '1', `(${out})`);

release();
console.log(bad ? `\nbackup-store-check: ${bad} case(s) failed` : '\nbackup-store-check: OK');
process.exit(bad ? 1 : 0);
