#!/usr/bin/env node
import pg from 'pg';
/**
 * Prove the app_logs retention prune cannot do the two things that took the site
 * down in issue #223:
 *
 *   1. It must delete ONLY rows past the retention window, never fresh rows.
 *   2. Two prunes running at once must not both run the delete. The in-memory
 *      throttle in logger.ts resets on every serverless cold start, so the only
 *      thing standing between a request burst and a pile of concurrent
 *      full-table deletes is the advisory lock. If the lock ever stops holding,
 *      this fails.
 *
 * The prune SQL here is a copy of logger.ts `pruneAppLogs`, kept in step by
 * hand; if you change one, change both. The probe seeds its own marked rows and
 * deletes every one of them at the end, whatever the outcome.
 *
 *   doppler run -p squareup -c prd -- node scripts/prune-probe.mjs
 */
const LOCK_KEY = 74583242;
const BATCH = 5000;
const RETENTION = '14 days';
const MARK = `prune-probe-${Date.now()}`;

const PRUNE = `with g as (select pg_try_advisory_xact_lock($1) as got),
       doomed as (
         select l.id from squareup.app_logs l, g
          where g.got and l.wrote_at < now() - interval '${RETENTION}'
          limit $2)
  delete from squareup.app_logs where id in (select id from doomed)`;

const mk = () => new pg.Client({ connectionString: process.env.SQUAREUP_DATABASE_URL, ssl: { rejectUnauthorized: false } });

function fail(msg) { console.error(`prune-probe FAIL: ${msg}`); process.exitCode = 1; }

async function seed(db, wroteAt) {
  const r = await db.query(
    `insert into squareup.app_logs (ts, level, event, message, wrote_at)
     values (now(), 'info', $1, $2, $3) returning id`,
    [MARK, MARK, wroteAt]
  );
  return r.rows[0].id;
}

async function main() {
  const db = mk();
  await db.connect();
  let agedId, freshId, holder;
  try {
    // One row well past the window, one brand new. Both tagged with MARK.
    agedId = await seed(db, new Date(Date.now() - 30 * 864e5).toISOString());
    freshId = await seed(db, new Date().toISOString());

    // 1. Concurrency: hold the advisory lock on a second connection, then prune.
    // The prune must find the lock taken and delete nothing, including the aged row.
    holder = mk();
    await holder.connect();
    await holder.query('begin');
    const got = await holder.query('select pg_try_advisory_xact_lock($1) as got', [LOCK_KEY]);
    if (got.rows[0].got !== true) throw new Error('probe could not take the lock to simulate contention');
    const blocked = await db.query(PRUNE, [LOCK_KEY, BATCH]);
    if (blocked.rowCount !== 0) fail(`prune ran while the lock was held (deleted ${blocked.rowCount})`);
    const agedStill = await db.query('select 1 from squareup.app_logs where id = $1', [agedId]);
    if (agedStill.rowCount !== 1) fail('aged row was deleted while the lock was held');
    await holder.query('rollback'); // releases the xact lock
    await holder.end(); holder = null;

    // 2. Correctness: with the lock free, prune deletes the aged row and keeps the fresh one.
    await db.query(PRUNE, [LOCK_KEY, BATCH]);
    const agedGone = await db.query('select 1 from squareup.app_logs where id = $1', [agedId]);
    if (agedGone.rowCount !== 0) fail('aged row survived a prune');
    const freshKept = await db.query('select 1 from squareup.app_logs where id = $1', [freshId]);
    if (freshKept.rowCount !== 1) fail('fresh row was deleted by a prune');

    if (!process.exitCode) console.log('prune-probe OK: lock serialises the prune, and it cuts only aged rows');
  } finally {
    if (holder) { try { await holder.query('rollback'); } catch {} await holder.end(); }
    await db.query('delete from squareup.app_logs where event = $1', [MARK]);
    await db.end();
  }
}

main().catch((e) => { fail(e.message); process.exit(1); });
