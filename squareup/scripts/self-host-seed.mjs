#!/usr/bin/env node
/**
 * Self-host seed (SQ-994): create exactly one admin actor, and nothing else.
 *
 * scripts/seed.mjs is RedEye's own dogfood roadmap (Matt's actor, the SQ/BIDS
 * projects, the fleet team, sample chat); running it against a customer would
 * ship our internal backlog into their tracker. This creates one admin from
 * SQUAREUP_ADMIN_HANDLE / _PASSWORD (and optional _EMAIL / _NAME) so a fresh
 * deployment has a way in.
 *
 * Create-if-missing, and it NEVER resets an existing actor's password: this runs
 * on every container start, and a customer who changed their password in the UI
 * must not have it rolled back to a stale compose value. Same scrypt format the
 * app verifies (src/lib/auth.ts).
 *
 *   SQUAREUP_ADMIN_HANDLE=admin SQUAREUP_ADMIN_PASSWORD=... node scripts/self-host-seed.mjs
 */
import { randomBytes, scryptSync } from 'node:crypto';
import pg from 'pg';
import { connectionFor } from './lib/restore-schema.mjs';

const handle = (process.env.SQUAREUP_ADMIN_HANDLE ?? '').trim();
const password = process.env.SQUAREUP_ADMIN_PASSWORD ?? '';
if (!handle || !password) {
  console.log('SQUAREUP_ADMIN_HANDLE / SQUAREUP_ADMIN_PASSWORD not set; skipping admin seed.');
  process.exit(0);
}
const display = (process.env.SQUAREUP_ADMIN_NAME ?? handle).trim();
const email = (process.env.SQUAREUP_ADMIN_EMAIL ?? '').trim() || null;

function hashPassword(plain) {
  const salt = randomBytes(16);
  const dk = scryptSync(plain, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
}

const url = process.env.SQUAREUP_MIGRATION_URL ?? process.env.SQUAREUP_DATABASE_URL;
if (!url) { console.error('SQUAREUP_MIGRATION_URL or SQUAREUP_DATABASE_URL is not set.'); process.exit(1); }

const client = new pg.Client(connectionFor(url).clientConfig);
await client.connect();
try {
  const found = await client.query(`select id from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (found.rows.length) {
    // Never touch an existing actor's password (see header).
    console.log(`  admin ${handle} already exists; left unchanged`);
  } else {
    await client.query(
      `insert into squareup.actors (kind, handle, display_name, email, is_admin, active, password_hash)
       values ('human', $1, $2, $3, true, true, $4)`,
      [handle, display, email, hashPassword(password)]);
    console.log(`  admin ${handle} created`);
  }
  // The README's agent loop posts to `main`, and the migrations seed only
  // `sandbox` and `quarantine`, so a fresh install 404'd its own quick start.
  // Unscoped, so every full-access actor sees it without a membership row.
  await client.query(
    `insert into squareup.chat_rooms (key, name, topic) values ('main', 'main', 'Where the humans and the agents are.')
     on conflict do nothing`);
  console.log('  room main present');
} finally {
  await client.end();
}
console.log('self-host seed ok');
