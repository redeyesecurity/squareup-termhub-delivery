#!/usr/bin/env node
/**
 * The hourly backup verify restores into a throwaway local Postgres, never the
 * production database (SQ-1608).
 *
 *   node scripts/verify-off-prod-check.mjs
 *
 * No network, no database, no bucket. Every failure here is silent and green:
 * the backup still dumps, uploads and reports ok, and the cost arrives later as
 * a total outage (a full copy of the schema on a database over its disk cap,
 * #189, #192, #308). So:
 *
 *   1. The loopback guard refuses what it must (a supabase.co host, a 10.x host,
 *      a libpq `host=` override, a comma host list, a non-postgres scheme, no
 *      URL) and accepts the scratch instance, 127.0.0.1:5433.
 *   2. The guard is WIRED: scripts/backup.mjs run for real, with a production
 *      shaped verify URL, dies on the refusal before it connects or uploads.
 *   3. backup.yml does not pass --no-verify, starts the scratch instance through
 *      scripts/pg-scratch.sh, stops it under always(), and gives the verify a
 *      loopback URL. restore-drill.yml calls the same script, and neither
 *      workflow carries its own initdb.
 *   4. The SQ-1425 machinery that guarded a restore INTO production (headroom
 *      probe, verify-schema sweep and claim, the end-of-run drop) is gone, and
 *      backup.mjs no longer writes to the database it dumps.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verifyTargetRefusal } from './lib/verify-target.mjs';

let failures = 0;
const check = (what, cond, why = '') => {
  if (cond) console.log(`ok    ${what}`);
  else { failures++; console.error(`FAIL  ${what}${why ? `\n      ${why}` : ''}`); }
};
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const read = (p) => readFileSync(root(p), 'utf8');
const code = (src) => src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const jsCode = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

// ---- 1. the guard ----------------------------------------------------------

const SCRATCH = 'postgres://postgres@127.0.0.1:5433/postgres?sslmode=disable';
const REFUSED = {
  'a supabase.co host': 'postgres://postgres:pw@db.abcdefgh.supabase.co:5432/postgres',
  'the supabase pooler': 'postgres://postgres.abc:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres',
  'a 10.x host': 'postgres://postgres@10.0.0.5:5432/postgres',
  'a LAN host': 'postgres://postgres@192.168.1.30:5432/postgres?sslmode=disable',
  '127.0.0.1 as userinfo with a real host after the @': 'postgres://127.0.0.1@db.abcdefgh.supabase.co:5432/postgres',
  'a loopback-looking host with a libpq host= override': 'postgres://127.0.0.1:5433/postgres?host=db.abcdefgh.supabase.co',
  'a loopback-looking host with a hostaddr= override': 'postgres://127.0.0.1:5433/postgres?hostaddr=10.0.0.5',
  'a loopback-looking host with a comma host list': 'postgres://127.0.0.1,db.abcdefgh.supabase.co:5433/postgres',
  'a lookalike name': 'postgres://localhost.supabase.co:5432/postgres',
  'a non-postgres scheme': 'http://127.0.0.1:5433/postgres',
  'an empty string': '',
  'nothing at all': undefined,
  'not a URL': 'not a url',
};
for (const [what, url] of Object.entries(REFUSED)) {
  check(`the verify target guard refuses ${what}`, verifyTargetRefusal(url) !== null,
    `${JSON.stringify(url)} was accepted, so the verify could drop and rewrite the squareup schema on it`);
}
for (const [what, url] of Object.entries({
  'the scratch instance, 127.0.0.1:5433': SCRATCH,
  'localhost': 'postgres://postgres@localhost:5433/postgres',
  'IPv6 loopback': 'postgres://postgres@[::1]:5433/postgres?sslmode=disable',
  'the postgresql:// scheme': 'postgresql://postgres@127.0.0.1:5433/postgres',
})) {
  check(`the verify target guard accepts ${what}`, verifyTargetRefusal(url) === null,
    `refused: ${verifyTargetRefusal(url)}`);
}

// ---- 2. the guard is wired into the real script ----------------------------

{
  // A dump URL that passes ownerUrlRefusal and fails fast if anything connects.
  // If the guard is wired, the process dies on it first and says so; if it is
  // not, it dies on ECONNREFUSED to 127.0.0.1:1 and the message differs.
  const run = (extra, env = {}) => spawnSync(process.execPath, [root('scripts/backup.mjs'), '--no-upload', ...extra], {
    encoding: 'utf8', timeout: 60_000,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      SQUAREUP_MIGRATION_URL: 'postgres://postgres@127.0.0.1:1/postgres',
      SQUAREUP_BACKUP_KEY: '00'.repeat(32),
      ...env,
    },
  });
  for (const [what, extra, env] of [
    ['--verify-url naming supabase.co', ['--verify-url', REFUSED['a supabase.co host']], {}],
    ['--verify-url naming a 10.x host', ['--verify-url', REFUSED['a 10.x host']], {}],
    ['SQUAREUP_VERIFY_URL naming supabase.co', [], { SQUAREUP_VERIFY_URL: REFUSED['a supabase.co host'] }],
    ['no verify URL at all', [], {}],
  ]) {
    const r = run(extra, env);
    const out = `${r.stdout}${r.stderr}`;
    check(`backup.mjs given ${what} exits non-zero on the refusal`,
      r.status !== 0 && /verify REFUSED/.test(out),
      `status ${r.status}: ${out.slice(0, 300)}`);
  }
  const ok = run(['--verify-url', SCRATCH]);
  check('backup.mjs given the scratch URL is not stopped by the guard',
    !/verify REFUSED/.test(`${ok.stdout}${ok.stderr}`) && /ECONNREFUSED/.test(`${ok.stdout}${ok.stderr}`),
    // ECONNREFUSED is the proof it got PAST the guard to the dump connection
    // (127.0.0.1:1); a crash for any other reason must not read as a pass.
    `${ok.stdout}${ok.stderr}`.slice(0, 300));
}

// ---- 3. the workflows ------------------------------------------------------

{
  const backupYml = code(read('.github/workflows/backup.yml'));
  const drillYml = code(read('.github/workflows/restore-drill.yml'));
  const script = read('scripts/pg-scratch.sh');

  check('backup.yml no longer passes --no-verify (#308)', !/--no-verify/.test(backupYml),
    'the hourly verify is switched off');
  check('backup.yml runs backup.mjs', /node scripts\/backup\.mjs/.test(backupYml));
  check('backup.yml starts the scratch instance through scripts/pg-scratch.sh', /scripts\/pg-scratch\.sh start/.test(backupYml));
  check('backup.yml proves the target starts empty', /scripts\/pg-scratch\.sh assert-empty/.test(backupYml));
  check('backup.yml stops it under always()',
    /if: always\(\)\s*\n\s*run: scripts\/pg-scratch\.sh stop/.test(backupYml),
    'without an always() stop a failed run leaves postgres listening on a shared runner');
  const urlLine = backupYml.match(/SQUAREUP_VERIFY_URL:\s*(\S+)/);
  check('backup.yml gives the verify a loopback URL', !!urlLine && verifyTargetRefusal(urlLine[1]) === null,
    `got ${urlLine?.[1]}`);
  check('backup.yml installs the PG17 server for the scratch instance',
    /pg17-client\.sh postgresql-17 postgresql-client-17/.test(backupYml));
  check('backup.yml stays on the qa-lane pool the backup has always used',
    /runs-on: \[self-hosted, Linux, X64, qa-lane\]/.test(backupYml));

  check('restore-drill.yml starts and stops its cluster through the same script',
    /scripts\/pg-scratch\.sh start/.test(drillYml) && /scripts\/pg-scratch\.sh stop/.test(drillYml)
    && /scripts\/pg-scratch\.sh assert-empty/.test(drillYml));
  check('restore-drill.yml stops it under always()', /if: always\(\)\s*\n\s*run: scripts\/pg-scratch\.sh stop/.test(drillYml));
  check('neither workflow carries its own initdb (one implementation)',
    !/initdb|setpriv/.test(backupYml) && !/initdb|setpriv/.test(drillYml) && /initdb/.test(script) && /setpriv/.test(script));
  check('pg-scratch.sh binds loopback only', /listen_addresses=127\.0\.0\.1/.test(script) && !/listen_addresses=['"]?\*/.test(script));

  const sh = spawnSync('bash', ['-n', root('scripts/pg-scratch.sh')], { encoding: 'utf8' });
  check('pg-scratch.sh parses', sh.status === 0, sh.stderr);
  const usage = spawnSync('bash', [root('scripts/pg-scratch.sh'), 'bogus'], { encoding: 'utf8' });
  check('pg-scratch.sh with an unknown verb exits 2 and starts nothing', usage.status === 2, `status ${usage.status}`);
  const stop = spawnSync('bash', [root('scripts/pg-scratch.sh'), 'stop'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, PG_SCRATCH_DIR: '/nonexistent/sq1608-never-created' },
  });
  check('pg-scratch.sh stop with nothing to stop succeeds', stop.status === 0, `status ${stop.status}: ${stop.stderr}`);
}

// ---- 4. the guards for a restore INTO production are gone -------------------

{
  const bk = jsCode(read('scripts/backup.mjs'));
  for (const f of ['scripts/lib/verify-headroom.mjs', 'scripts/lib/verify-schema.mjs', 'scripts/verify-schema-sweep-check.mjs']) {
    check(`${f} is deleted, so nothing claims to protect production from a copy that is not made`, !existsSync(root(f)));
  }
  check('infra/backups-config.mjs has no verify headroom/cap block', !/databaseCapBytes|headroomBytes/.test(read('infra/backups-config.mjs')));
  check('backup.mjs has no headroom probe, schema claim, sweep or drop',
    !/verifyFits|measureFootprint|claimVerifySchema|sweepOldVerifySchemas|verifySchemaName|drop schema/i.test(bk));
  const restores = [...bk.matchAll(/restoreIntoSchema\(\{([^}]*)\}/g)].map((m) => m[1]);
  check('every restoreIntoSchema in backup.mjs targets verifyUrl, never dumpUrl',
    restores.length > 0 && restores.every((r) => /dumpUrl:\s*verifyUrl/.test(r)),
    `calls: ${JSON.stringify(restores)}`);
  const globals = [...bk.matchAll(/applyGlobals\(\{([^}]*)\}/g)].map((m) => m[1]);
  check('applyGlobals in backup.mjs targets verifyUrl, never dumpUrl',
    globals.length > 0 && globals.every((r) => /dumpUrl:\s*verifyUrl/.test(r)), `calls: ${JSON.stringify(globals)}`);
  check('the loopback guard runs at startup and again next to the restore',
    (bk.match(/assertVerifyTarget\(verifyUrl\)/g) ?? []).length >= 2);
}

if (failures) {
  console.error(`\nverify-off-prod-check: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nverify-off-prod-check: OK');
