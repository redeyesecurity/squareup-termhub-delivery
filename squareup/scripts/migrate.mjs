#!/usr/bin/env node
// Applies db/*.sql in filename order, once each, tracked in squareup.schema_migrations.
// Connection comes from SQUAREUP_DATABASE_URL (Doppler: squareup/prd).
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { connectionFor } from './lib/restore-schema.mjs';
import { labelConnection } from './lib/pool-saturation.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dbDir = join(here, '..', 'db');
// Migrations need to CREATE things, so they run as the owner. The running app
// holds a role that can only reach its own schema (#19), and that is what
// SQUAREUP_DATABASE_URL is now; the owner lives in SQUAREUP_MIGRATION_URL.
const url = process.env.SQUAREUP_MIGRATION_URL ?? process.env.SQUAREUP_DATABASE_URL;
if (!url) {
  console.error('SQUAREUP_MIGRATION_URL is not set. Run under `doppler run -p squareup -c prd --`.');
  process.exit(1);
}

// TLS is required by the managed database and absent on the throwaway Postgres
// the restore drill migrates against, so an explicit sslmode in the URL wins.
const client = new pg.Client(connectionFor(url).clientConfig);
await client.connect();
// Named for the pool alarm (#310): a migration taking DDL locks and a backup
// holding checkouts are both `postgres` through the pooler, and criterion two of
// the issue is that a saturating consumer is attributable rather than anonymous.
await labelConnection(client, 'squareup-migrate');
await client.query('create schema if not exists squareup');
await client.query(`create table if not exists squareup.schema_migrations (
  filename text primary key, applied_at timestamptz not null default now())`);

const applied = new Set(
  (await client.query('select filename from squareup.schema_migrations')).rows.map((r) => r.filename)
);
const files = readdirSync(dbDir).filter((f) => f.endsWith('.sql')).sort();

// --status: report what a real run would apply and apply nothing. The local
// deploy's dry run uses it (#417). It still runs the idempotent create-if-not-
// exists above, which a real run does first anyway.
if (process.argv.includes('--status')) {
  const pending = files.filter((f) => !applied.has(f));
  console.log(`applied ${files.length - pending.length}, pending ${pending.length}`);
  for (const f of pending) console.log(`pending ${f}`);
  await client.end();
  process.exit(0);
}

for (const f of files) {
  if (applied.has(f)) { console.log(`skip  ${f}`); continue; }
  const sql = readFileSync(join(dbDir, f), 'utf8');
  process.stdout.write(`apply ${f} ... `);
  try {
    await client.query('begin');
    await client.query(sql);
    await client.query('insert into squareup.schema_migrations (filename) values ($1)', [f]);
    await client.query('commit');
    console.log('ok');
  } catch (e) {
    await client.query('rollback');
    console.log('FAILED');
    console.error(e.message);
    process.exit(1);
  }
}
await client.end();
console.log('migrations up to date');
