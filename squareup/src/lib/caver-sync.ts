import https from 'node:https';
// Extensions required, not style: scripts/audit-anchor-run.mjs (SQ-987
// slice 1) reaches this file through audit-anchor.ts, and Node strips
// rather than compiles a script's imports (db.ts's own comment, SQ-809).
import { logger } from './logger.ts';

/**
 * Caver sync: SquareUP acting on Caver (SQ-992 actions-out, redeye_squareup #245).
 *
 * Decision (Matt, 2026-09-19): Caver exposes a general incident/notable API and
 * SquareUP just calls it. No bespoke signed callback endpoint. So this is a thin
 * client of caver-go's case-tool API (caver-go docs/contracts/case-tool-api.md):
 * a case moving to Done closes the source notable with a verdict and a note, a
 * reopen reopens it, a comment becomes a note, an assignment sets the owner,
 * and every call carries the case as `external_ref` so the notable links back.
 *
 * Two halves, on purpose. `planCaverSync` is pure: given what happened in
 * SquareUP it returns the exact HTTP calls, so scripts/caver-sync-check.mjs can
 * pin the mapping with no database and no network. `runCaverSync` is the
 * network half: fail-closed on config (URL, key and the enable flag gate as one,
 * like caver-action-client.ts), best-effort, never throws into the write that
 * asked for it.
 *
 * A case knows its notable through `issues.external_ref = "caver:<detection id>"`,
 * stamped by caver-receiver.ts when it opens the case. A case without that
 * prefix is not Caver's and produces no calls.
 */

import {
  SYNC_ENVS, caverSyncEnabled, planCaverSync, type CaverCall, type SyncEvent,
} from './caver-sync-plan.ts';
export {
  caverDetectionOf, caverRefFor, caverOpenUrl, dispositionFor, planCaverSync, caverSyncEnabled, CAVER_REF_PREFIX,
} from './caver-sync-plan.ts';
export type { CaverCall, SyncEvent } from './caver-sync-plan.ts';

const { URL_ENV, KEY_ENV, ENABLED_ENV } = SYNC_ENVS;
const CA_ENV = 'CAVER_GATEWAY_CA_PEM';
/** Same PEM, base64 on one line, for .env files that cannot carry newlines. */
const CA_B64_ENV = 'CAVER_GATEWAY_CA_PEM_B64';

function gatewayCA(): string | null {
  const pem = process.env[CA_ENV]?.trim();
  if (pem) return pem;
  const b64 = process.env[CA_B64_ENV]?.trim();
  if (!b64) return null;
  try { return Buffer.from(b64, 'base64').toString('utf8'); } catch { return null; }
}

export type SyncOutcome =
  | { sent: true; status: number; replayed: boolean }
  | { sent: false; reason: 'not_configured' | 'nothing' | 'error'; detail?: string };

/** The one socket-level call both request() and runCaverCall() build on. */
function send(base: string, key: string, ca: string | null, call: CaverCall): Promise<{ status: number; replayed: boolean; text: string }> {
  const u = new URL(call.path, base.endsWith('/') ? base : base + '/');
  const payload = JSON.stringify(call.body);
  const agent = u.protocol === 'https:' ? new https.Agent(ca ? { ca } : {}) : undefined;
  return new Promise((resolve, reject) => {
    const req = https.request(u, {
      method: call.method, agent,
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Idempotency-Key': call.idempotencyKey,
      },
      timeout: 10_000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        replayed: res.headers['idempotent-replayed'] === 'true',
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

function request(base: string, key: string, ca: string | null, call: CaverCall): Promise<{ status: number; replayed: boolean }> {
  return send(base, key, ca, call);
}

/**
 * Execute a plan. Logs each outcome with the case and call, never the key.
 * Best-effort: a Caver that is down must not fail the SquareUP write.
 */
export async function runCaverSync(calls: CaverCall[]): Promise<SyncOutcome> {
  if (calls.length === 0) return { sent: false, reason: 'nothing' };
  if (!caverSyncEnabled()) {
    logger.info('caver.sync_not_configured', `caver sync is inert: set ${ENABLED_ENV}, ${URL_ENV} and ${KEY_ENV} to enable`, {});
    return { sent: false, reason: 'not_configured' };
  }
  const base = process.env[URL_ENV]!.trim();
  const key = process.env[KEY_ENV]!.trim();
  const ca = gatewayCA();
  let last: SyncOutcome = { sent: false, reason: 'nothing' };
  for (const call of calls) {
    try {
      const r = await request(base, key, ca, call);
      const ok = r.status >= 200 && r.status < 300;
      (ok ? logger.info : logger.error).call(logger, ok ? 'caver.sync_sent' : 'caver.sync_refused',
        `caver ${call.method} ${call.path} -> ${r.status}${r.replayed ? ' (replayed)' : ''}`,
        { method: call.method, path: call.path, status: r.status, idempotency_key: call.idempotencyKey });
      last = { sent: true, status: r.status, replayed: r.replayed };
    } catch (err) {
      logger.error('caver.sync_failed', `caver ${call.method} ${call.path} failed: ${(err as Error).message}`,
        { method: call.method, path: call.path });
      last = { sent: false, reason: 'error', detail: (err as Error).message };
    }
  }
  return last;
}

/**
 * Run a single call and hand back what Caver said, for the one caller that
 * cannot proceed without reading the response body (#250, the evidence
 * deposit: the locker id and digest only exist in the 201 body).
 * runCaverSync ignores the body on purpose (SyncOutcome is best-effort and
 * fire-and-forget); this THROWS on a transport failure instead, and returns
 * whatever status Caver sent for the caller to interpret, because
 * updateIssue's enforcement needs a rejection it can turn into an HttpError,
 * not a logged line nobody reads before the transaction it is inside commits.
 * Callers that need the fail-closed config gate check `caverSyncEnabled()`
 * themselves first, same as `runCaverSync` does internally, so a config error
 * and a 502 from Caver are never the same HttpError code.
 */
export async function runCaverCall(call: CaverCall): Promise<{ status: number; body: unknown }> {
  if (!caverSyncEnabled()) {
    throw new Error(`caver sync is not configured: set ${ENABLED_ENV}, ${URL_ENV} and ${KEY_ENV}`);
  }
  const base = process.env[URL_ENV]!.trim();
  const key = process.env[KEY_ENV]!.trim();
  const ca = gatewayCA();
  const { status, text } = await send(base, key, ca, call);
  let body: unknown = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  return { status, body };
}

/** Plan and run in one call, for the hooks. Never throws. */
export async function syncToCaver(ev: SyncEvent): Promise<SyncOutcome> {
  try {
    return await runCaverSync(planCaverSync(ev));
  } catch (err) {
    logger.error('caver.sync_failed', `caver sync threw: ${(err as Error).message}`, {});
    return { sent: false, reason: 'error', detail: (err as Error).message };
  }
}
