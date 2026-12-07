/**
 * Roles, memberships and grants in the backup artefact (redeye_squareup#193,
 * SQ-1424).
 *
 * WHAT WAS WRONG. The hourly dump ran `--no-owner --no-privileges`, so a restore
 * produced tables that exist and an application that cannot read them. The
 * database has `squareup_app` (the app role, `search_path` pinned to `squareup`)
 * and `authenticator`, and neither the roles nor a single grant was in the
 * artefact. Nothing failed: the restore came up clean and the app got
 * `permission denied for table issues`, which is the kind of recovery you only
 * find out about during a recovery.
 *
 * WHY DROPPING THE FLAGS IS NOT THE FIX. Roles live OUTSIDE any database, so
 * pg_dump cannot see them at all: it can only emit GRANT statements naming roles
 * it assumes already exist. Restoring privileges into a cluster whose roles do
 * not match fails on the first GRANT. So the globals are dumped SEPARATELY, as
 * their own artefact beside the data one, and a restore applies them FIRST.
 * `--no-owner` stays: ownership is a property of the target cluster, and every
 * restore path here already runs as the owner.
 *
 * TWO OBJECTS, ONE STAMP. `hourly/<stamp>.sql.gz.enc` carries the schema and the
 * data; `hourly/<stamp>.roles.sql.gz.enc` carries the globals, same envelope,
 * same tier prefix, so the bucket lifecycle expires them together and neither
 * can age out while the other stays. Putting the globals INSIDE the data
 * artefact was the other option and it is the wrong one: the hourly verify
 * restores that artefact into a scratch schema on the LIVE database, and a
 * single file would mean running CREATE ROLE and cluster-wide GRANT against
 * production every hour.
 *
 * `--no-role-passwords` IS NOT COSMETIC. Measured against the live database on
 * 2026-10-10: without it, `pg_dumpall --globals-only` succeeds and emits
 * SCRAM-SHA-256 verifiers for ten roles, `supabase_admin` (SUPERUSER),
 * `postgres`, `authenticator`, `squareup_app` and the rest of the platform's
 * logins. The artefact is AES-256-GCM encrypted, but an hourly object carrying
 * every password verifier in the cluster makes losing the backup key a credential
 * breach on top of a data breach. The roles, their attributes, their settings and
 * their memberships restore without them; a recovery sets passwords from Doppler.
 * The CRM's nightly full backup made the same call (ETAIROS_CRM#385).
 *
 * The KEY SHAPES are not here. `ARTEFACT_SUFFIX`, `GLOBALS_SUFFIX`,
 * `isGlobalsKey` and `globalsKeyFor` live in `backup-tiers.mjs` beside the other
 * rules about what a bucket key is, because `backup-freshness.mjs` has to tell a
 * roles object from an artefact and is deliberately free of heavy imports: this
 * module pulls in `pg`, and the cheapest check in the repo should not need the
 * heaviest dependency.
 */
import { spawnSync } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import pg from 'pg';
import { connectionFor, writeDecryptedDump } from './restore-schema.mjs';
import { withTempDir } from './tmpdir.mjs';

/** The argv, exported so the check script reads the real one rather than a copy. */
export const GLOBALS_DUMP_ARGS = ['--globals-only', '--no-role-passwords'];

/**
 * Roles, memberships and settings for the whole cluster, as SQL text.
 *
 * Small (5.7 KB on 2026-10-10, 16 roles) so it is read into memory rather than
 * streamed; the data dump is the one with a size problem (#185).
 *
 * Supabase's `postgres` is not a true superuser, so this can be refused outright
 * on some projects. It is NOT caught here: on this database it works, and a
 * backup that quietly ships without the half of itself that makes a restore
 * usable is the defect this whole change exists to remove. A loud failed backup
 * is the louder, safer answer, the same call #309 made about the pooler.
 */
export function dumpGlobals(dumpUrl) {
  const { psqlConn } = connectionFor(dumpUrl);
  const r = spawnSync('pg_dumpall', [...GLOBALS_DUMP_ARGS, '--dbname', psqlConn],
    { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw new Error(`pg_dumpall failed to start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`pg_dumpall --globals-only failed: ${(r.stderr ?? '').slice(0, 500)}`);
  const sql = r.stdout ?? '';
  // Exit 0 with nothing in it is the shape a restricted role produces, and it
  // reads as success everywhere downstream.
  if (!/^CREATE ROLE /m.test(sql)) {
    throw new Error(`pg_dumpall --globals-only returned ${sql.length} bytes with no CREATE ROLE in it`);
  }
  return sql;
}

/** Every role the globals artefact creates. */
export function rolesCreatedIn(globalsSql) {
  const roles = new Set();
  for (const line of globalsSql.split('\n')) {
    const m = /^CREATE ROLE\s+(?:"([^"]+)"|([^\s;]+))\s*;/.exec(line);
    if (m) roles.add(m[1] ?? m[2]);
  }
  return roles;
}

/**
 * The grantees named on one line of a dump, or an empty array.
 *
 * PUBLIC is dropped: it is a pseudo-role that always exists and can never be
 * created, so counting it as missing would fail every run. `public` is reserved,
 * so no real role is lost by matching case-insensitively.
 */
function granteesOn(line) {
  if (!/^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES|ALTER TABLE|ALTER SEQUENCE|ALTER FUNCTION|ALTER SCHEMA|ALTER VIEW)\b/i.test(line)) return [];
  const names = [];
  const forRole = /\bFOR ROLE\s+(?:"([^"]+)"|([^\s,;]+))/i.exec(line);
  if (forRole) names.push(forRole[1] ?? forRole[2]);
  // The LAST `TO`/`FROM` is the grantee list: an `ALTER DEFAULT PRIVILEGES ...
  // GRANT ... TO role` line has two, and a function signature can contain the
  // word as part of a type or a default.
  const tail = /\s(?:TO|FROM)\s+([^;]+);\s*$/i.exec(line);
  if (tail) {
    for (const raw of tail[1].split(',')) {
      const name = raw.trim()
        .replace(/\s+WITH\s+(GRANT|ADMIN)\s+OPTION$/i, '')
        .replace(/^"(.*)"$/, '$1');
      if (name) names.push(name);
    }
  }
  return names.filter((n) => !/^public$/i.test(n));
}

/**
 * Every role the DATA artefact's privileges name, read off the dump on disk.
 *
 * Line by line over a stream, never as one string: the dump is hundreds of MB
 * and `readFileSync().toString()` is the 512 MB ceiling that broke every restore
 * path for 25 hours (#185).
 *
 * A COPY data block is skipped, exactly as the schema rewriter skips it. A chat
 * message in SquareUP can legitimately contain the text
 * `GRANT ALL ON TABLE x TO somebody;`, and treating that row as a grant would
 * fail the backup over the contents of a comment.
 */
export async function rolesReferencedIn(dumpPath) {
  const roles = new Set();
  let inCopy = false;
  const lines = createInterface({ input: createReadStream(dumpPath), crlfDelay: Infinity });
  for await (const line of lines) {
    if (inCopy) {
      if (line === '\\.') inCopy = false;
      continue;
    }
    if (/^COPY /.test(line)) { inCopy = true; continue; }
    for (const name of granteesOn(line)) roles.add(name);
  }
  return roles;
}

/**
 * The roles the data artefact's grants name that the globals artefact does not
 * create, sorted.
 *
 * This is the hourly assertion, and it is the one that would have caught #193:
 * the pair of artefacts is self-consistent or the run fails. It needs no
 * database and no restore, so it is safe to run on every backup, including the
 * ones that skip the restore-verify (#308).
 */
export function missingRoles(referenced, created) {
  return [...referenced].filter((r) => !created.has(r)).sort();
}

/**
 * Apply a globals artefact to a target cluster, then report which of the roles
 * it was supposed to create are actually there.
 *
 * NOT `--single-transaction`, and the exit status is deliberately not treated as
 * the answer. A cluster dump restored into a cluster that already exists always
 * has statements that cannot apply: `CREATE ROLE postgres` on a Postgres that
 * has a `postgres`, `ALTER ROLE supabase_admin WITH SUPERUSER` where the target
 * has no supabase, a `GRANTED BY` naming a role the target never had. Every one
 * of those is an error psql reports and none of them means the restore failed.
 * So the statements are applied one at a time, the stderr is handed back for the
 * operator to read, and the PASS/FAIL comes from asking the target which roles
 * exist afterwards. An exit code would answer a question nobody asked.
 *
 * The roles it was supposed to create are read out of the artefact itself, here,
 * rather than asked of the caller: the artefact is the only thing that knows,
 * and a caller that had to decrypt it a second time to find out would be a
 * second place this envelope is opened.
 *
 * @returns {{created:string[], present:string[], missing:string[], notices:string}}
 */
export async function applyGlobals({ dumpUrl, encrypted, keyHex }) {
  const { clientConfig, psqlConn } = connectionFor(dumpUrl);
  let notices = '';
  let created = [];
  await withTempDir('squareup-globals-', async (dir) => {
    const file = join(dir, 'globals.sql');
    await writeDecryptedDump({ encrypted, keyHex, destPath: file, rename: null });
    // Small enough to read whole: 5.7 KB on 2026-10-10. The DATA artefact is the
    // one that must never become a string (#185).
    created = [...rolesCreatedIn(readFileSync(file, 'utf8'))].sort();
    const r = spawnSync('psql', ['-q', '-f', file, psqlConn], { stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error) throw new Error(`psql failed to start: ${r.error.message}`);
    notices = (r.stderr ?? '').toString();
  });

  const db = new pg.Client(clientConfig);
  await db.connect();
  try {
    const { rows } = await db.query('select rolname from pg_roles where rolname = any($1)', [created]);
    const present = rows.map((r) => r.rolname).sort();
    return { created, present, missing: created.filter((r) => !present.includes(r)), notices };
  } finally {
    await db.end();
  }
}
