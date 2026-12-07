#!/usr/bin/env node
/**
 * A failed audit write leaves a trace in the chain (redeye_squareup#466),
 * pinned with no database.
 *
 * Before 0.106.2 a failed `recordAudit` inserted nothing and logged one
 * prunable line; seq comes from the last row that exists, so the chain
 * stayed contiguous and audit-verify reported it intact over a row that
 * never landed. This drives the REAL writer (src/lib/audit-write.ts,
 * `makeAuditWriter`, the same code src/lib/audit.ts wires to Postgres) over
 * an in-memory chain whose transaction commits or rolls back like one, with
 * failures injected per insert, and checks:
 *
 *   1. a failed write puts an `audit.write_failed` row in the chain, and
 *      `verifyAuditChain` (what audit-verify runs) verifies and counts it;
 *   2. a forged write_failed row is a break, not a count;
 *   3. fail-closed: `auditedTx` rolls the mutation back and throws a 503
 *      `AuditUnavailableError` when its row cannot be written, including
 *      when the write_failed row cannot be written either (tried twice,
 *      then `audit.write_lost` logged); `recordAuditRequired` likewise;
 *      fail-open `recordAudit` never throws;
 *   4. nothing from an injected detail, object id or action name reaches
 *      the failure row raw;
 *   5. dispatch: a refused `dispatch.request` row stops the outbound call
 *      and the `dispatched` event;
 *   6. the consequential call sites use the fail-closed writers, so a later
 *      edit back to plain `recordAudit` reds here.
 *
 *   node --experimental-strip-types scripts/audit-write-failed-check.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AuditUnavailableError, makeAuditWriter, WRITE_FAILED_ACTION, WRITE_LOST_EVENT, writeFailedInput,
} from '../src/lib/audit-write.ts';
import { canonicalJson, normalizeAuditDetail, verifyAuditChain } from '../src/lib/audit-chain.ts';
import { HttpError } from '../src/lib/http-error.ts';
import { startDispatch } from '../src/lib/dispatch.ts';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/* --------------------------------------------- an in-memory chain with tx */

/**
 * `failInsert(action, attempt)` decides whether the audit insert for that
 * action throws; `attempt` counts inserts of that action so far. Mutations
 * (any other SQL) are buffered and committed with the transaction.
 */
function fakeDb(failInsert = () => null) {
  const rows = [];
  const mutations = [];
  const attempts = {};
  const logs = [];
  const tx = async (fn) => {
    const pendingRows = [];
    const pendingMut = [];
    const c = {
      q: async (text, params = []) => {
        if (text.includes('pg_advisory_xact_lock')) return [];
        if (text.includes('insert into squareup.audit_events')) {
          const action = params[6];
          attempts[action] = (attempts[action] ?? 0) + 1;
          const err = failInsert(action, attempts[action]);
          if (err) throw err;
          pendingRows.push({
            seq: params[1], at: params[2], actor_id: params[3], actor_handle: params[4], actor_kind: params[5],
            action, object_type: params[7], object_id: params[8], project_key: params[9], room_key: params[10],
            request_id: params[11], ip: params[12], detail_text: params[13],
            detail: JSON.parse(params[13]), prev_hash: params[14], hash: params[15],
          });
          return [];
        }
        pendingMut.push({ text, params });
        return [{ id: 'm-1' }];
      },
      q1: async (text, params = []) => {
        if (text.includes('from squareup.audit_events')) {
          const all = [...rows, ...pendingRows];
          const last = all[all.length - 1];
          return last ? { seq: String(last.seq), hash: last.hash } : null;
        }
        return (await c.q(text, params))[0] ?? null;
      },
    };
    const out = await fn(c);
    rows.push(...pendingRows);
    mutations.push(...pendingMut);
    return out;
  };
  const log = (event, message, fields) => logs.push({ event, message, fields });
  let t = Date.parse('2026-12-03T12:00:00.000Z');
  const writer = makeAuditWriter({ tx, log, now: () => new Date(t++) });
  return { rows, mutations, attempts, logs, writer };
}
const verify = (rows) => verifyAuditChain('default', rows, 1, null);
const ctx = { actor: { id: 'a-1', handle: 'matt', kind: 'human' }, requestId: 'req-1', ip: '10.0.0.1' };
const pgDown = () => Object.assign(new Error('connection terminated: password=hunter2 detail="secret"'), { code: '08006' });
const failOnly = (action, err = pgDown) => (a) => (a === action ? err() : null);
const failAll = () => pgDown();

/* ----------------------------------------------------- 1. trace in chain */
console.log('a failed write leaves an audit.write_failed row the verifier counts');
{
  const db = fakeDb();
  await db.writer.recordAudit(ctx, { action: 'issue.read', objectType: 'issue', objectId: 'SQ-1' });
  const ok = await db.writer.recordAudit(ctx, { action: 'card.revoke', objectType: 'actor', objectId: 'otter_47', detail: { n: 10n } });
  await db.writer.recordAudit(ctx, { action: 'issue.read', objectType: 'issue', objectId: 'SQ-2' });
  check('recordAudit returns false for a refused detail, and does not throw', ok === false);
  check('three rows: the read, the failure row, the read', db.rows.map((r) => r.action).join(',') === `issue.read,${WRITE_FAILED_ACTION},issue.read`);
  const f = db.rows[1];
  check('failure row names the failed action, outcome proceeded, code detail_not_json',
    f.detail.failed_action === 'card.revoke' && f.detail.outcome === 'proceeded' && f.detail.error_code === 'detail_not_json');
  check('failure row keeps the actor and request of the failed write', f.actor_handle === 'matt' && f.request_id === 'req-1');
  check('a detail with no JSON form is digested lossy, not dropped', f.detail.detail_digest === 'lossy' && /^[0-9a-f]{64}$/.test(f.detail.detail_sha256));
  const rep = verify(db.rows);
  check('verifyAuditChain: intact', rep.ok && rep.checked === 3, JSON.stringify(rep.broken));
  check('verifyAuditChain: counts one write_failed, with action, outcome, code',
    rep.writeFailed.length === 1 && rep.writeFailed[0].seq === 2 && rep.writeFailed[0].failed_action === 'card.revoke'
    && rep.writeFailed[0].outcome === 'proceeded' && rep.writeFailed[0].error_code === 'detail_not_json');
}
{
  const db = fakeDb(failOnly('issue.update'));
  const ok = await db.writer.recordAudit(ctx, { action: 'issue.update', objectType: 'issue', objectId: 'SQ-3', detail: { fields: ['title'] } });
  const f = db.rows[0];
  check('a database failure: write_failed row with the SQLSTATE as its code', ok === false && f?.action === WRITE_FAILED_ACTION && f.detail.error_code === 'pg_08006');
  check('the canonical digest is the hash the row would have committed to',
    f.detail.detail_digest === 'canonical' && f.detail.detail_sha256 === sha(canonicalJson(normalizeAuditDetail({ fields: ['title'] }))));
  check('the failure line in the log names it', db.logs.some((l) => l.event === 'audit.write_failed' && l.fields.action === 'issue.update'));
}

/* ------------------------------------------------- 2. a forged failure row */
console.log('a forged write_failed row is a break, not a count');
{
  const db = fakeDb(failOnly('issue.update'));
  await db.writer.recordAudit(ctx, { action: 'issue.update', objectType: 'issue', objectId: 'SQ-3' });
  const forged = db.rows.map((r) => ({ ...r, detail: { ...r.detail, failed_action: 'issue.read' } }));
  const rep = verify(forged);
  check('edited failed_action breaks the chain', !rep.ok && rep.broken?.seq === 1);
  check('and is not counted', rep.writeFailed.length === 0);
}

/* ----------------------------------------------------------- 3. modes */
console.log('fail-closed: auditedTx and recordAuditRequired');
{
  const db = fakeDb();
  const v = await db.writer.auditedTx(ctx, async (c) => {
    await c.q('insert into squareup.api_keys ...', ['k']);
    return { value: 'minted', audit: { action: 'apikey.mint', objectType: 'api_key', objectId: 'k-1', detail: { name: 'k' } } };
  });
  check('success: value returned, mutation and row both committed', v === 'minted' && db.mutations.length === 1 && db.rows[0]?.action === 'apikey.mint');
  check('success: verifies, no write_failed', verify(db.rows).ok && verify(db.rows).writeFailed.length === 0);
}
{
  const db = fakeDb(failOnly('apikey.mint'));
  let err = null;
  try {
    await db.writer.auditedTx(ctx, async (c) => {
      await c.q('insert into squareup.api_keys ...', ['k']);
      return { value: 'minted', audit: { action: 'apikey.mint', objectType: 'api_key', objectId: 'k-1', detail: { name: 'k' } } };
    });
  } catch (e) { err = e; }
  check('audit row refused: AuditUnavailableError, an HttpError 503 audit_unavailable',
    err instanceof AuditUnavailableError && err instanceof HttpError && err.status === 503 && err.code === 'audit_unavailable');
  check('the error message carries nothing from the database error', err && !/hunter2|secret|08006/.test(err.message));
  check('the mutation rolled back', db.mutations.length === 0);
  check('a write_failed row, outcome refused', db.rows.length === 1 && db.rows[0].action === WRITE_FAILED_ACTION && db.rows[0].detail.outcome === 'refused');
  check('verify counts it as refused', verify(db.rows).writeFailed[0]?.outcome === 'refused');
}
{
  const db = fakeDb(failAll);
  let err = null;
  try {
    await db.writer.auditedTx(ctx, async (c) => {
      await c.q('update squareup.legal_holds ...', ['h']);
      return { value: 1, audit: { action: 'retention.hold.release', objectType: 'legal_hold', objectId: 'h-1', detail: {} } };
    });
  } catch (e) { err = e; }
  check('both writes fail: still refused with 503', err instanceof AuditUnavailableError && err.status === 503);
  check('both writes fail: the mutation rolled back, nothing in the chain', db.mutations.length === 0 && db.rows.length === 0);
  check('the write_failed row was tried exactly twice', db.attempts[WRITE_FAILED_ACTION] === 2);
  const lost = db.logs.find((l) => l.event === WRITE_LOST_EVENT);
  check('audit.write_lost logged with action, outcome and tenant',
    lost && lost.fields.action === 'retention.hold.release' && lost.fields.outcome === 'refused' && lost.fields.tenant === 'default');
}
{
  const db = fakeDb(failAll);
  let err = null;
  try { await db.writer.recordAuditRequired(ctx, { action: 'dispatch.request', objectType: 'issue', objectId: 'SQ-9', detail: {} }); } catch (e) { err = e; }
  check('recordAuditRequired: throws 503 when nothing can be written', err instanceof AuditUnavailableError);
  const db2 = fakeDb(failAll);
  let threw = false;
  let ret;
  try { ret = await db2.writer.recordAudit(ctx, { action: 'issue.read', objectType: 'issue', objectId: 'SQ-1' }); } catch { threw = true; }
  check('recordAudit (fail-open): never throws, returns false, logs write_lost', !threw && ret === false && db2.logs.some((l) => l.event === WRITE_LOST_EVENT));
}
{
  const db = fakeDb();
  let err = null;
  try {
    await db.writer.auditedTx(ctx, async (c) => {
      await c.q('update ...', []);
      throw new HttpError(404, 'not_found', 'no such hold');
    });
  } catch (e) { err = e; }
  check("the work's own error propagates unchanged, no write_failed row",
    err instanceof HttpError && err.status === 404 && !(err instanceof AuditUnavailableError) && db.rows.length === 0 && db.mutations.length === 0);
  const v = await db.writer.auditedTx(ctx, async () => ({ value: null, audit: null }));
  check('no audit row asked for (a no-op): nothing written', v === null && db.rows.length === 0);
}

/* ----------------------------------------------------- 4. no injection */
console.log('nothing injected reaches the failure row raw');
{
  const INJ = 'INJECTED<script>alert(1)</script>';
  const db = fakeDb();
  // A non-JSON detail carrying attacker strings in keys and values, an
  // object id and keys that are not plain tokens, and an action name that is
  // not a dotted name: every one of them must stay out of the stored row.
  await db.writer.recordAudit(ctx, {
    action: `issue.read ${INJ}`,
    objectType: `issue ${INJ}`,
    objectId: `SQ-1\n{"forged":"${INJ}"}`,
    projectKey: `P ${INJ}`,
    roomKey: `r ${INJ}`,
    detail: { [INJ]: INJ, nested: { why: INJ, n: 1n } },
  });
  const stored = JSON.stringify(db.rows);
  check('a failure row was written', db.rows.length === 1 && db.rows[0].action === WRITE_FAILED_ACTION);
  check('no injected string anywhere in the stored row', !stored.includes('INJECTED') && !stored.includes('forged') && !stored.includes('<script>'));
  const d = db.rows[0].detail;
  check('the action name becomes `invalid`', d.failed_action === 'invalid' && db.rows[0].object_id === 'invalid');
  check('the object id is replaced by its sha256', d.object_id === null && d.object_id_sha256 === sha(`SQ-1\n{"forged":"${INJ}"}`));
  check('project and room keys that are not plain tokens are dropped', db.rows[0].project_key === null && db.rows[0].room_key === null && d.object_type === null);
  check('the failure detail has exactly the fixed keys',
    Object.keys(d).sort().join(',') === 'detail_digest,detail_sha256,error_code,failed_action,object_id,object_id_sha256,object_type,outcome');
  check('verify still reads it as intact', verify(db.rows).ok);
}
{
  // A normalisable detail lost to a database error: the detail's own text
  // still must not travel.
  const db = fakeDb(failOnly('comment.create'));
  await db.writer.recordAudit(ctx, { action: 'comment.create', objectType: 'issue', objectId: 'SQ-1', detail: { body: 'SECRET-BODY-TEXT' } });
  check('a JSON detail is hashed, not copied', db.rows.length === 1 && !JSON.stringify(db.rows).includes('SECRET-BODY-TEXT'));
  check('the database error text stays out of the chain row', !JSON.stringify(db.rows).includes('hunter2'));
  const pure = writeFailedInput({ action: 'a.b', detail: { x: 'SECRET' } }, new Error('audit-chain: detail.x is a Map'), 'proceeded');
  check('writeFailedInput: the normaliser message (it names paths) is reduced to a code',
    pure.detail.error_code === 'detail_not_json' && !JSON.stringify(pure).includes('detail.x'));
}

/* ------------------------------------------------------------ 5. dispatch */
console.log('dispatch: a refused dispatch.request row stops the outbound call');
{
  const rec = { audit: [], events: [], scheduled: 0 };
  const deps = {
    claim: async () => ({ ok: true, via: 'in_sprint' }),
    announce: async () => ({ id: 1 }),
    addComment: async () => ({ id: 'c-1' }),
    logEvent: async (e) => { rec.events.push(e.kind); },
    audit: async (action) => {
      if (action === 'dispatch.request') throw new AuditUnavailableError(action);
      rec.audit.push(action);
    },
    schedule: () => { rec.scheduled++; },
  };
  const job = {
    issue: { id: 'i-1', key: 'SQ-9', project_id: 'p-1', project_key: 'SQ', title: 't', body: null, type: null, priority: null, status: null },
    agent: { id: 'ag-1', handle: 'otter_47', kind: 'agent' },
    by: { id: 'h-1', handle: 'matt', kind: 'human' },
    room: null, leaseMinutes: 60,
    config: { url: 'http://127.0.0.1:9/v1/chat/completions', token: 't', model: 'm', timeoutMs: 1000 },
  };
  let err = null;
  try { await startDispatch(deps, job); } catch (e) { err = e; }
  check('startDispatch rethrows the 503', err instanceof AuditUnavailableError && err.status === 503);
  check('the outbound call was never scheduled', rec.scheduled === 0);
  check('no `dispatched` event was written', !rec.events.some((k) => /dispatch/.test(k)));
}

/* ------------------------------------------- 6. the call sites stay closed */
console.log('consequential call sites use the fail-closed writers');
{
  const src = (rel) => readFileSync(join(ROOT, rel), 'utf8');
  /** The text of the `auditedTx(` call (to its closing `});`) containing `needle`, or null. */
  const insideAuditedTx = (text, needle) => {
    let i = text.indexOf('auditedTx(');
    while (i !== -1) {
      const end = text.indexOf('\n  });', i);
      const block = text.slice(i, end === -1 ? undefined : end);
      if (block.includes(needle)) return true;
      i = text.indexOf('auditedTx(', i + 1);
    }
    return false;
  };
  const sites = [
    ['apikey.mint', 'src/app/api/v1/keys/route.ts', "action: 'apikey.mint'"],
    ['card.issue', 'src/lib/agent-cards.ts', "action: 'card.issue'"],
    ['actor.quarantine_lift', 'src/lib/model.ts', "action: 'actor.quarantine_lift'"],
    ['retention.hold.release', 'src/lib/retention.ts', "action: 'retention.hold.release'"],
    ['retention.policy.update', 'src/lib/retention.ts', "action: 'retention.policy.update'"],
    ['export.requested', 'src/lib/exports.ts', 'action: EXPORT_ACTIONS.requested'],
    ['export.downloaded', 'src/lib/exports.ts', 'action: EXPORT_ACTIONS.downloaded'],
  ];
  for (const [name, file, needle] of sites) {
    check(`${name} is written inside auditedTx (${file})`, insideAuditedTx(src(file), needle));
  }
  const dispatchRoute = src('src/app/api/v1/issues/[key]/dispatch/route.ts');
  check("dispatch.request goes through recordAuditRequired", /action === 'dispatch\.request'\) await recordAuditRequired\(/.test(dispatchRoute));
  const cardRoute = src('src/app/api/v1/actors/[handle]/card/route.ts');
  check('the card route no longer writes card.issue fail-open', !cardRoute.includes("action: 'card.issue'"));
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall audit write-failure checks passed');
process.exit(failures ? 1 : 0);
