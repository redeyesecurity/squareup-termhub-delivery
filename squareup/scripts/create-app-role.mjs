#!/usr/bin/env node
/**
 * Give the app role its password and write the least-privilege connection string.
 *
 * Runs as the owner (SQUAREUP_DATABASE_URL, which is still the migration
 * credential), sets the password on `squareup_app`, and prints the URL the
 * running app should use. It proves the boundary before it prints anything:
 * the new role must be able to read its own schema and must NOT be able to read
 * the CRM's, or there was no point.
 *
 *   doppler run -p squareup -c prd -- node scripts/create-app-role.mjs
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const ownerUrl = process.env.SQUAREUP_MIGRATION_URL ?? process.env.SQUAREUP_DATABASE_URL;
if (!ownerUrl) { console.error('SQUAREUP_MIGRATION_URL is not set'); process.exit(1); }

const owner = new pg.Client({ connectionString: ownerUrl, ssl: { rejectUnauthorized: false } });
await owner.connect();

const password = process.env.SQUAREUP_APP_ROLE_PASSWORD ?? randomBytes(24).toString('base64url');
await owner.query(`alter role squareup_app with password '${password.replace(/'/g, "''")}'`);
await owner.end();

// Supabase's pooler routes by `user.projectref`, so the role name needs the
// project ref suffix exactly as the owner's does.
const u = new URL(ownerUrl);
const ref = u.username.split('.')[1];
u.username = ref ? `squareup_app.${ref}` : 'squareup_app';
u.password = password;
const appUrl = u.toString();

const app = new pg.Client({ connectionString: appUrl, ssl: { rejectUnauthorized: false } });
await app.connect();

const who = await app.query(`select current_user`);
console.log('connected as:', who.rows[0].current_user);

const own = await app.query(`select count(*)::int as n from squareup.issues`);
console.log(`can read squareup.issues: ${own.rows[0].n} rows`);

let crmBlocked = false;
try {
  await app.query(`select count(*) from public.bids`);
  console.log('CAN READ public.bids: the boundary is NOT in place, refusing to print a URL');
} catch (e) {
  crmBlocked = /permission denied/i.test(e.message);
  console.log(`public.bids: ${crmBlocked ? 'permission denied, as intended' : e.message.slice(0, 80)}`);
}

let crmListBlocked = false;
try {
  const t = await app.query(
    `select count(*)::int as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'`);
  // information_schema only lists what you have privileges on, so 0 is the answer we want.
  crmListBlocked = t.rows[0].n === 0;
  console.log(`public tables visible to the app role: ${t.rows[0].n}`);
} catch { crmListBlocked = true; }

await app.end();

if (!crmBlocked) process.exit(1);

console.log('\nboundary holds. Store this as SQUAREUP_DATABASE_URL for the RUNNING APP,');
console.log('and keep the owner URL as SQUAREUP_MIGRATION_URL for scripts/migrate.mjs:\n');
console.log(appUrl);
