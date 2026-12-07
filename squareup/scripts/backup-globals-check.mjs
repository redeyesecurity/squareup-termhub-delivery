#!/usr/bin/env node
/**
 * The backup artefact carries the roles and grants its data needs
 * (redeye_squareup#193, SQ-1424).
 *
 * Every rule here fails silently, and fails on the one day it is read. A dump
 * taken `--no-privileges` restores clean and hands the application
 * `permission denied for table issues`; a dump whose grants name a role nothing
 * in the bucket creates stops halfway through the only restore that mattered;
 * and a globals object mistaken for a data artefact makes a drill report every
 * table missing. None of those raise anything in production, so they are
 * asserted here with no database, no bucket and no clock.
 *
 *   node scripts/backup-globals-check.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBALS_DUMP_ARGS, missingRoles, rolesCreatedIn, rolesReferencedIn } from './lib/backup-globals.mjs';
import {
  ARTEFACT_SUFFIX, artefactsFor, GLOBALS_SUFFIX, globalsKeyFor, isGlobalsKey,
} from './lib/backup-tiers.mjs';
import { renameSchema } from './lib/restore-schema.mjs';
import { withTempDir } from './lib/tmpdir.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/**
 * A script's source with its comments removed.
 *
 * The checks below ask what the code DOES, and these scripts explain themselves
 * at length: `backup.mjs` carries a paragraph about why `--no-privileges` is
 * gone, which contains the flag, and a paragraph about why only
 * `--schema=squareup` is dumped, which contains the flag again. Scanning the raw
 * file reads both as the code still doing the thing it says it stopped doing.
 *
 * Block comments go, and so do whole lines that are nothing but a line comment.
 * A trailing `//` is left alone on purpose: `s3://` lives in these files and
 * cutting at the first slash pair would take half of real statements with it.
 */
const codeOf = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((l) => !/^\s*\/\//.test(l))
  .join('\n');

// ---- 1. one stamp, two objects ---------------------------------------------
// The derivation is the only thing joining the pair. Get it wrong and the
// upload writes an orphan while the drill fetches nothing, both quietly.
const prefixes = { hourly: 'hourly/', daily: 'daily/', monthly: 'monthly/' };
const tiered = artefactsFor({
  now: new Date('2026-10-10T20:30:00Z'), hasDailyToday: false, hasMonthlyThisMonth: false, prefixes,
});
check('every tier writes a key this module can derive a sibling for',
  tiered.every((a) => a.key.endsWith(ARTEFACT_SUFFIX)),
  `(${tiered.map((a) => a.tier).join(', ')})`);
for (const { tier, key } of tiered) {
  const sibling = globalsKeyFor(key);
  check(`${tier}: the globals object sits under the same prefix, so one lifecycle rule expires both`,
    sibling.startsWith(prefixes[tier]) && sibling.endsWith(GLOBALS_SUFFIX), `(${sibling})`);
  check(`${tier}: the sibling shares the data artefact's stamp`,
    sibling.slice(0, -GLOBALS_SUFFIX.length) === key.slice(0, -ARTEFACT_SUFFIX.length));
  check(`${tier}: a globals key is recognisable as one`, isGlobalsKey(sibling) && !isGlobalsKey(key));
}
const threw = (fn) => { try { fn(); return false; } catch { return true; } };
check('deriving a sibling from a sibling throws rather than inventing a key',
  threw(() => globalsKeyFor('hourly/2026-10-10-20-30-00.roles.sql.gz.enc')));
check('deriving a sibling from something that is not an artefact throws',
  threw(() => globalsKeyFor('hourly/2026-10-10-20-30-00.tar')));

// ---- 2. what the globals artefact declares ---------------------------------
check('CREATE ROLE lines are the roles, quoted or not',
  [...rolesCreatedIn([
    'CREATE ROLE squareup_app;',
    'ALTER ROLE squareup_app WITH LOGIN;',
    'CREATE ROLE "odd-name";',
    '-- CREATE ROLE commented_out;',
  ].join('\n'))].sort().join(',') === 'odd-name,squareup_app');

// ---- 3. what the data artefact's privileges name ---------------------------
// The lines are copied from a real `pg_dump --schema=squareup --no-owner` of the
// live database on 2026-10-10, including the three ALTER DEFAULT PRIVILEGES
// statements docs/BACKUPS.md claimed were carrying the app role's grants through
// a restore while --no-privileges was stripping them out.
const DUMP = [
  '--',
  '-- Name: squareup; Type: ACL; Schema: -; Owner: postgres',
  '--',
  'GRANT USAGE ON SCHEMA squareup TO squareup_app;',
  'GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE squareup.issues TO squareup_app;',
  'GRANT ALL ON SEQUENCE squareup.events_id_seq TO squareup_app;',
  'GRANT ALL ON FUNCTION squareup.age_label(ts timestamp with time zone) TO squareup_app;',
  'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA squareup GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO squareup_app;',
  'REVOKE ALL ON TABLE squareup.audit_events FROM PUBLIC;',
  'GRANT SELECT ON TABLE squareup.actors TO reader_one, reader_two;',
  // A COPY block. SquareUP is a ticket tracker: a comment body can be anything,
  // including SQL, and reading a row as a grant would fail the backup over the
  // contents of a message.
  'COPY squareup.comments (id, body) FROM stdin;',
  '1\tGRANT ALL ON TABLE squareup.issues TO attacker_role;',
  '2\tALTER DEFAULT PRIVILEGES FOR ROLE nobody IN SCHEMA squareup GRANT ALL ON TABLES TO ghost_role;',
  '\\.',
  'GRANT SELECT ON TABLE squareup.labels TO squareup_app;',
].join('\n');

await withTempDir('squareup-globals-check-', async (dir) => {
  const path = join(dir, 'dump.sql');
  writeFileSync(path, DUMP);
  const referenced = [...await rolesReferencedIn(path)].sort();
  check('every grantee in the dump is collected, across tables, sequences, functions and the schema',
    ['postgres', 'reader_one', 'reader_two', 'squareup_app'].every((r) => referenced.includes(r)),
    `(${referenced.join(', ')})`);
  check('ALTER DEFAULT PRIVILEGES contributes its FOR ROLE as well as its grantee',
    referenced.includes('postgres') && referenced.includes('squareup_app'));
  check('PUBLIC is not counted as a role, it can never be created',
    !referenced.some((r) => /^public$/i.test(r)));
  check('a GRANT inside a COPY data block is row data, not a grant',
    !referenced.includes('attacker_role') && !referenced.includes('ghost_role'));
  check('parsing resumes after the COPY block ends',
    referenced.includes('squareup_app'));

  // ---- 4. the hourly assertion ---------------------------------------------
  const created = rolesCreatedIn('CREATE ROLE squareup_app;\nCREATE ROLE postgres;\n');
  check('a dump granting to a role the globals do not create is a failed backup',
    missingRoles(await rolesReferencedIn(path), created).join(',') === 'reader_one,reader_two');
  check('a self-consistent pair passes',
    missingRoles(new Set(['squareup_app']), created).length === 0);
});

// ---- 5. the flags ----------------------------------------------------------
check('the globals dump asks for globals and nothing else', GLOBALS_DUMP_ARGS.includes('--globals-only'));
// Measured 2026-10-10: without this flag pg_dumpall succeeds and emits
// SCRAM-SHA-256 verifiers for ten roles, supabase_admin and postgres among them.
// An hourly object holding every login secret in the cluster turns losing the
// backup key into a credential breach.
check('role passwords are never in the artefact', GLOBALS_DUMP_ARGS.includes('--no-role-passwords'));

const backupSrc = codeOf(readFileSync('scripts/backup.mjs', 'utf8'));
check('backup.mjs no longer strips privileges', !backupSrc.includes('--no-privileges'));
check('backup.mjs still leaves ownership to the target cluster', backupSrc.includes("'--no-owner'"));
// #193 item 3. `public` in this database is the CRM and has its own verified
// nightly full-database image (ETAIROS_CRM#385); the platform schemas are
// Supabase-managed and either conflict on a restore back into Supabase or fail
// on a restore into vanilla Postgres. Widening this is a decision for a person,
// not a tidy-up, and this is what makes somebody read docs/BACKUPS.md first.
const schemaFlags = backupSrc.match(/--schema=[a-z_]+/g) ?? [];
check('the dump is still scoped to the squareup schema alone',
  schemaFlags.join(',') === '--schema=squareup', `(${schemaFlags.join(', ') || 'none'})`);
check('no platform schema has been added to the dump',
  !/--schema=(auth|storage|realtime|vault|extensions|public)\b/.test(backupSrc));

const orphanAt = backupSrc.indexOf('missingRoles(referenced, created)');
const uploadAt = backupSrc.indexOf('store.put(');
check('the pair is checked for consistency BEFORE anything is uploaded',
  orphanAt >= 0 && uploadAt >= 0 && orphanAt < uploadAt, `(check at ${orphanAt}, first upload at ${uploadAt})`);
const dataPut = backupSrc.indexOf('store.put(Key, enc');
const globalsPut = backupSrc.indexOf('store.put(globalsKey, globalsEnc');
check('the data object is written before its globals sibling, so a half-finished run leaves the period uncovered',
  dataPut >= 0 && globalsPut >= 0 && dataPut < globalsPut);
check('the period existence check ignores globals objects',
  /store\.list\(Prefix\)\)\.some\(\(o\) => !isGlobalsKey\(o\.key\)\)/.test(backupSrc));

// The globals dump is a SECOND binary the hourly job now depends on, and the
// job's preflight asserted only pg_dump. dumpGlobals() runs after the 925 MB
// dump, so a runner whose pg_dumpall is missing or not 17 would pay for the
// whole dump and then fail, every hour, which is the shape of failure the
// preflight exists to move to the front of the job.
const backupWorkflow = readFileSync('.github/workflows/backup.yml', 'utf8');
check('the backup job asserts the pg_dumpall its globals need, not only pg_dump',
  /pg_dumpall --version \| grep -q 'PostgreSQL\) 17'/.test(backupWorkflow));
const assertAt = backupWorkflow.indexOf('pg_dumpall --version | grep');
const dumpAt = backupWorkflow.indexOf('node scripts/backup.mjs');
check('that assertion runs before the dump, so a bad client costs no 925 MB',
  assertAt >= 0 && dumpAt >= 0 && assertAt < dumpAt);

const drillSrc = codeOf(readFileSync('scripts/restore-drill.mjs', 'utf8'));
check('the drill never mistakes a globals object for the newest artefact',
  drillSrc.includes('newestAcrossTiers(store)')
  && /if \(!e\.lastModified \|\| isGlobalsKey\(e\.key\)\) continue/.test(codeOf(readFileSync('scripts/lib/backup-store.mjs', 'utf8'))));
check('the drill asks the fresh instance whether the app role can read and write',
  drillSrc.includes('has_table_privilege') && drillSrc.includes("'squareup.issues', 'select'"));

// ---- 6. the verify must not reach outside its scratch schema ---------------
// With privileges in the dump, the hourly verify now replays ACL statements. If
// the schema rewrite missed one, `ALTER DEFAULT PRIVILEGES ... IN SCHEMA
// squareup` would change the LIVE schema's default privileges from a job whose
// whole purpose is to touch nothing. Every form that mentions the schema has to
// come out scoped to the scratch copy.
const scratched = renameSchema([
  'GRANT USAGE ON SCHEMA squareup TO squareup_app;',
  'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA squareup GRANT ALL ON TABLES TO squareup_app;',
  'GRANT SELECT ON TABLE squareup.issues TO squareup_app;',
].join('\n'), 'squareup', 'squareup_verify_x');
check('no privilege statement survives the rewrite still pointing at the live schema',
  !/\b(SCHEMA squareup|squareup\.)(?!_verify_x)/.test(scratched),
  scratched.split('\n')[1]);

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall backup globals checks passed');
process.exit(failures ? 1 : 0);
