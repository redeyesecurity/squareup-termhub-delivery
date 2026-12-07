#!/usr/bin/env node
/**
 * The backup owner URL is refused on the transaction pool (redeye_squareup#309).
 *
 * Silent failure mode: a connection string is just a string, and the one that
 * took SquareUP down on 2026-09-24 differed from a safe one by four characters
 * in the port. Nothing else in the repo reads the port. This asserts the
 * refusal exists, fires on exactly the unsafe shape, and lets the safe shapes
 * through, and that backup.mjs calls it before it connects.
 *
 *   node scripts/backup-owner-pool-check.mjs
 */
import { readFileSync } from 'node:fs';
import { ownerUrlRefusal } from './lib/backup-owner-url.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const unsafe = 'postgresql://postgres.abc:pw@aws-1-us-east-1.pooler.supabase.com:6543/postgres';
const session = 'postgresql://postgres.abc:pw@aws-1-us-east-1.pooler.supabase.com:5432/postgres?sslmode=verify-full';
const direct = 'postgresql://postgres:pw@db.abc.supabase.co:5432/postgres';
const local = 'postgres://postgres:pw@127.0.0.1:5432/postgres';
const localOdd = 'postgres://postgres:pw@127.0.0.1:6543/postgres';

const r = ownerUrlRefusal(unsafe);
check('the transaction pool on 6543 is refused', r !== null);
check('the refusal names the incident and the fix', r !== null && /#309/.test(r) && /5432/.test(r));
check('session mode on the pooler host (5432) is accepted', ownerUrlRefusal(session) === null);
check('a direct db.<ref>.supabase.co connection is accepted', ownerUrlRefusal(direct) === null);
check('a local Postgres (the restore runbook) is accepted', ownerUrlRefusal(local) === null);
check('6543 on a non-pooler host is not refused, there is no shared pool to exhaust', ownerUrlRefusal(localOdd) === null);
check('garbage is refused rather than connected to', ownerUrlRefusal('not a url') !== null);

const src = readFileSync('scripts/backup.mjs', 'utf8');
const at = src.indexOf('ownerUrlRefusal(dumpUrl)');
const firstConnect = Math.min(...['spawnSync(', 'new pg.', 'connectionFor('].map((s) => src.indexOf(s)).filter((i) => i >= 0));
check('backup.mjs calls the refusal', at >= 0);
check('backup.mjs refuses BEFORE anything connects or forks pg_dump', at >= 0 && at < firstConnect, `(refusal at ${at}, first connect at ${firstConnect})`);

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall backup owner pool checks passed');
process.exit(failures ? 1 : 0);
