#!/usr/bin/env node
/**
 * Self-host bootstrap (SQ-994): create the roles db/001_init.sql expects, before
 * migrate runs.
 *
 * 001's last line is `revoke all on schema squareup from anon, authenticated;`,
 * which assumes Supabase's built-in roles. A from-scratch Postgres has neither,
 * so migrate.mjs dies on migration 001. This creates them as NOLOGIN roles
 * (they only ever receive revokes, never a login), plus the squareup_app role
 * db/012 grants to. Idempotent: safe to run on every `docker compose up`.
 *
 *   node scripts/self-host-bootstrap.mjs
 */
import pg from 'pg';
import { connectionFor } from './lib/restore-schema.mjs';

const url = process.env.SQUAREUP_MIGRATION_URL ?? process.env.SQUAREUP_DATABASE_URL;
if (!url) { console.error('SQUAREUP_MIGRATION_URL or SQUAREUP_DATABASE_URL is not set.'); process.exit(1); }

const client = new pg.Client(connectionFor(url).clientConfig);

// The db container may still be coming up when this runs, so retry the first
// connection rather than crash the whole entrypoint on a cold start.
let connected = false;
for (let attempt = 1; attempt <= 30 && !connected; attempt++) {
  try { await client.connect(); connected = true; }
  catch (err) {
    if (attempt === 30) throw err;
    console.log(`  waiting for database (${attempt})...`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}
try {
  for (const role of ['anon', 'authenticated', 'squareup_app']) {
    // do-block: CREATE ROLE has no IF NOT EXISTS, and two containers starting
    // together must not race each other into a duplicate-role error.
    await client.query(`do $$ begin
      if not exists (select 1 from pg_roles where rolname = '${role}') then
        create role ${role} nologin;
      end if;
    end $$;`);
    console.log(`  role ${role} present`);
  }
} finally {
  await client.end();
}
console.log('self-host bootstrap ok');
