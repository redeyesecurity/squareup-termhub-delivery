#!/usr/bin/env node
/**
 * caver-wire: the one-shot service in the `caver` compose profile (#247) that
 * finishes wiring a fresh evaluation Caver to this SquareUP so
 * `docker compose --profile caver up` is a single command, not a page of
 * curls.
 *
 * What "wired" means, end to end:
 *   1. Sign in to SquareUP as the admin (SQUAREUP_ADMIN_HANDLE/_PASSWORD, the
 *      same first-run admin self-host-seed.mjs creates) and mint a fresh API
 *      key. Minting is a session-only act (src/app/api/v1/keys/route.ts: "a
 *      key may not mint a key"), so this has to happen from a login, not a
 *      bearer token.
 *   2. Call Caver's SquareUP app-store pack (caver-go #4387,
 *      POST /api/slam/apps/squareup/enable) with that key, this SquareUP's
 *      internal URL and SQUAREUP_CAVER_WEBHOOK_SECRET. One call creates
 *      Caver's vault entries, the "squareup" notify channel and the
 *      "squareup" ticketing destination.
 *   3. If enable reports the destination's TLS as untrusted (expected: this
 *      SquareUP serves a self-signed cert, #261), accept it by fingerprint
 *      (POST .../ticketing/destinations/squareup/tls/accept), the same
 *      accept-on-first-use flow Settings > Ticketing uses (caver-go #4355).
 *
 * Idempotent: a marker file on the caver-wire-state volume means a restart or
 * a second `docker compose --profile caver up` does nothing. This is
 * deliberate, not just an optimization: Caver's enable route never overwrites
 * an existing vault secret (a customer's real rotation must survive a
 * re-enable), so calling it again with a FRESH api_key would only report a
 * vault_mismatch, wire nothing new, and leave a spare unused SquareUP key
 * lying around. Re-run explicitly by removing the marker or the volume.
 *
 * TLS trust for talking to both `app` (self-signed, squareup-tls volume) and
 * `caver` (self-signed when CAVER_TLS_MODE=self-signed, caver-run volume via
 * caver-ca-init) is handled by re-executing this script once with
 * NODE_EXTRA_CA_CERTS pointed at both PEMs concatenated: Node only reads that
 * variable at startup, so it cannot be set for the running process, only for
 * a child of it.
 *
 *   node scripts/self-host-wire-caver.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATE_DIR = process.env.SQUAREUP_WIRE_STATE ?? '/app/wire-state';
const MARKER = join(STATE_DIR, 'done');
const SQUAREUP_TLS_CERT = process.env.SQUAREUP_WIRE_APP_CERT ?? '/app/tls/cert.pem';
const CAVER_CA_PEM = process.env.SQUAREUP_WIRE_CAVER_CA ?? '/shared/caver-ca.pem';
const CAVER_RUN_CREDS = process.env.SQUAREUP_WIRE_CAVER_CREDS ?? '/var/lib/caver/creds.env';

function log(msg) { console.log(`[caver-wire] ${msg}`); }

// ---- idempotency: a marker from a prior successful run means there is
// nothing to do. Checked before the re-exec dance so a restarted container
// exits in milliseconds. --------------------------------------------------
if (existsSync(MARKER)) {
  log(`already wired (${MARKER} present); nothing to do. Remove it to re-wire.`);
  process.exit(0);
}

// ---- stage 1: wait for the certs, build a combined trust bundle, re-exec
// with NODE_EXTRA_CA_CERTS pointed at it. --------------------------------
if (!process.env.SQUAREUP_WIRE_REEXEC) {
  mkdirSync(STATE_DIR, { recursive: true });
  const deadline = Date.now() + 10 * 60 * 1000; // 10 min: caver's own healthcheck start_period is 420s
  async function waitFor(path, what) {
    while (!existsSync(path) || readFileSync(path, 'utf8').trim() === '') {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what} (${path})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  log('waiting for app and caver certificates...');
  await waitFor(SQUAREUP_TLS_CERT, 'the app\'s TLS cert');
  await waitFor(CAVER_CA_PEM, 'the caver-ca-init output');
  const bundle = join(STATE_DIR, 'ca-bundle.pem');
  writeFileSync(bundle, `${readFileSync(SQUAREUP_TLS_CERT, 'utf8')}\n${readFileSync(CAVER_CA_PEM, 'utf8')}\n`);
  log(`trust bundle written to ${bundle}, re-executing`);
  const child = spawn(process.execPath, [process.argv[1]], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: bundle, SQUAREUP_WIRE_REEXEC: '1' },
    stdio: 'inherit',
  });
  child.on('exit', (code) => process.exit(code ?? 1));
  child.on('error', (err) => { console.error(`[caver-wire] re-exec failed: ${err.message}`); process.exit(1); });
  // Never falls through: the parent's job ends at the child's exit.
  await new Promise(() => {});
}

// ---- stage 2 (re-exec'd, NODE_EXTRA_CA_CERTS trusts both self-signed certs) ---
const APP_URL = (process.env.SQUAREUP_WIRE_APP_URL ?? 'https://app:3007').replace(/\/+$/, '');
const CAVER_URL = (process.env.SQUAREUP_WIRE_CAVER_URL ?? 'https://caver:18088').replace(/\/+$/, '');
const HANDLE = need('SQUAREUP_ADMIN_HANDLE');
const PASSWORD = need('SQUAREUP_ADMIN_PASSWORD');
const WEBHOOK_SECRET = need('SQUAREUP_CAVER_WEBHOOK_SECRET');
const PROJECT = process.env.SQUAREUP_CAVER_CASE_PROJECT?.trim() || 'SOC';

function need(name) {
  const v = process.env[name];
  if (!v) { console.error(`[caver-wire] ${name} is not set`); process.exit(1); }
  return v;
}

async function retry(label, fn, attempts = 10, delayMs = 5000) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(); }
    catch (err) {
      lastErr = err;
      log(`${label}: attempt ${i}/${attempts} failed: ${err.message}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`${label}: gave up after ${attempts} attempts: ${lastErr.message}`);
}

// ---- 1. sign in, mint a key ------------------------------------------------
async function login() {
  const res = await fetch(`${APP_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ handle: HANDLE, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const cookie = res.headers.get('set-cookie');
  if (!cookie) throw new Error('login ok but no session cookie in the response');
  return cookie.split(';')[0];
}

async function mintKey(cookie) {
  const res = await fetch(`${APP_URL}/api/v1/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 'caver-ticketing', scopes: ['read', 'write'] }),
  });
  if (!res.ok) throw new Error(`mint key ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const { plaintext } = await res.json();
  if (!plaintext) throw new Error('mint key ok but no plaintext key in the response');
  return plaintext;
}

// ---- Caver admin bearer, read straight off the caver-run volume: creds.env
// is `export NAME='value'` shell assignments; CAVER_API_TOKENS is
// "secret:name:roles;...", the bearer is the first field. -------------------
function caverAdminToken() {
  if (!existsSync(CAVER_RUN_CREDS)) throw new Error(`${CAVER_RUN_CREDS} not found; is the caver-run volume mounted?`);
  const text = readFileSync(CAVER_RUN_CREDS, 'utf8');
  const m = text.match(/CAVER_API_TOKENS=['"]?([^'"\n]+)['"]?/);
  if (!m) throw new Error(`CAVER_API_TOKENS not found in ${CAVER_RUN_CREDS}`);
  return m[1].split(';')[0].split(':')[0];
}

// ---- 2. enable the SquareUP app-store pack on Caver ------------------------
async function enable(caverToken, apiKey) {
  const res = await fetch(`${CAVER_URL}/api/slam/apps/squareup/enable`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${caverToken}` },
    body: JSON.stringify({
      base_url: APP_URL,
      api_key: apiKey,
      webhook_signing_secret: WEBHOOK_SECRET,
      project: PROJECT,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`apps/squareup/enable ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// ---- 3. accept the self-signed cert Caver's probe found, if any -----------
async function acceptTls(caverToken, fingerprint) {
  const res = await fetch(`${CAVER_URL}/api/slam/ticketing/destinations/squareup/tls/accept`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${caverToken}` },
    body: JSON.stringify({ fingerprint_sha256: fingerprint }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`tls/accept ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

const cookie = await retry('login', login);
log('signed in as admin');
const apiKey = await retry('mint key', () => mintKey(cookie));
log('minted a SquareUP API key for Caver\'s ticketing adapter');

const caverToken = caverAdminToken();
const result = await retry('apps/squareup/enable', () => enable(caverToken, apiKey));
log(`enable: channel_changed=${result.channel_changed} destination_changed=${result.destination_changed} made_default=${result.made_default}`);

if (result.tls && result.tls.probed && !result.tls.trusted && result.tls.fingerprint_sha256) {
  log(`accepting self-signed cert, fingerprint ${result.tls.fingerprint_sha256}`);
  await retry('tls/accept', () => acceptTls(caverToken, result.tls.fingerprint_sha256));
  log('cert accepted');
} else if (result.tls) {
  log(`tls: trusted=${result.tls.trusted}`);
}

writeFileSync(MARKER, `${new Date().toISOString()} wired ok\n`);
log('done');
