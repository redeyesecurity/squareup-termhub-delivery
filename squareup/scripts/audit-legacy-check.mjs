#!/usr/bin/env node
/**
 * The audit chain's #464 fix, pinned with no database (redeye_squareup#464).
 *
 * Before 0.106.1, `recordAudit` hashed `detail` with a canonicaliser that
 * walked a JS Date's own keys (it has none) and so hashed it as `{}`, while
 * the row stored `JSON.stringify(detail)`, the Date's ISO string. Every
 * `card.issue` row (its `expires_at` is a Date from the driver) then failed
 * verification, so a real tamper looked like this false alarm, and the hash
 * never committed to the expiry, so editing it was undetectable.
 *
 * This checks the three halves of the fix:
 *   1. the writer: `normalizeAuditDetail` turns a Date into its ISO string,
 *      throws on anything with no single JSON form, and what it returns is
 *      what both the hash and the insert use;
 *   2. the verifier's legacy path: a row written by the OLD code (reproduced
 *      here with a verbatim copy of the old canonicaliser and a real Date) is
 *      reported as legacy, naming the field, not ok and not broken, while any
 *      OTHER field of it is still tamper-evident;
 *   3. the legacy gate: once a v2 row (only the fixed writer makes one) has
 *      been seen, a legacy-shaped row is a break.
 *
 *   node --experimental-strip-types scripts/audit-legacy-check.mjs
 */
import { createHash } from 'node:crypto';
import {
  canonicalJson, computeAuditHash, normalizeAuditDetail, verifyAuditChain, verifyAuditRowHash,
} from '../src/lib/audit-chain.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

/* The canonicaliser as it shipped from 0.82.0 to 0.106.0, verbatim apart
 * from the name: the thing that wrote every legacy row. */
function oldCanonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'boolean') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => oldCanonicalJson(v)).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${oldCanonicalJson(value[k])}`).join(',')}}`;
  }
  throw new Error(`type ${t}`);
}
function oldComputeAuditHash(i) {
  return createHash('sha256').update(oldCanonicalJson({
    tenant: i.tenant, seq: i.seq, at: i.at, actor: i.actor, action: i.action, object: i.object,
    project: i.project, room: i.room, request_id: i.request_id, detail: i.detail ?? null, prev_hash: i.prev_hash,
  }), 'utf8').digest('hex');
}

/** What the database hands back for a jsonb column: JSON.parse of what was inserted. */
const stored = (detail) => JSON.parse(JSON.stringify(detail));

const TENANT = 'default';
const EXPIRES = new Date('2026-12-31T23:59:59.123Z');

/** Build a StoredAuditRow the way recordAudit (new or old) would have written it. */
function writeRow({ seq, prevHash, action = 'card.issue', detail, writer }) {
  const base = {
    tenant: TENANT, seq, at: `2026-12-0${(seq % 9) + 1}T10:00:00.000Z`,
    actor: { id: 'a1', handle: 'matt', kind: 'human' },
    action, object: { type: 'actor', id: 'otter_47' }, project: null, room: null, request_id: `req-${seq}`,
    prev_hash: prevHash,
  };
  let hash;
  let insertedDetail;
  if (writer === 'old') {
    // pre-0.106.1 recordAudit: hash the raw detail, insert JSON.stringify(raw).
    hash = oldComputeAuditHash({ ...base, detail });
    insertedDetail = stored(detail);
  } else {
    // 0.106.1 recordAudit: normalise once, hash and insert the same object.
    const d = normalizeAuditDetail(detail);
    hash = computeAuditHash({ ...base, detail: d });
    insertedDetail = stored(d);
  }
  return {
    seq, at: base.at, actor_id: 'a1', actor_handle: 'matt', actor_kind: 'human', action,
    object_type: 'actor', object_id: 'otter_47', project_key: null, room_key: null, request_id: base.request_id,
    detail: insertedDetail, prev_hash: prevHash, hash,
  };
}
const cardDetail = () => ({
  operator: 'matt', scope_actions: ['deploy', 'restart'], expires_at: EXPIRES,
  authority: 'production', tested_ref: 'PR-1', drilled_what: 'rollback',
});

console.log('the old writer really did hash a Date as {} (reproduces #464)');
{
  const row = writeRow({ seq: 1, prevHash: null, detail: cardDetail(), writer: 'old' });
  check('the stored expires_at is the ISO string', row.detail.expires_at === EXPIRES.toISOString());
  check('the old hash equals a v1 hash with expires_at as {}',
    row.hash === computeAuditHash({
      tenant: TENANT, seq: 1, at: row.at, actor: { id: 'a1', handle: 'matt', kind: 'human' }, action: 'card.issue',
      object: { type: 'actor', id: 'otter_47' }, project: null, room: null, request_id: 'req-1',
      detail: { ...row.detail, expires_at: {} }, prev_hash: null,
    }, 1));
}

console.log('normalizeAuditDetail: Dates, absent values, plain JSON');
{
  const n = normalizeAuditDetail(cardDetail());
  check('a Date becomes its ISO string', n.expires_at === EXPIRES.toISOString());
  check('the normalised detail survives the jsonb round trip unchanged',
    canonicalJson(n) === canonicalJson(stored(n)));
  check('a nested Date and a Date in an array are normalised too',
    JSON.stringify(normalizeAuditDetail({ a: { b: EXPIRES }, c: [EXPIRES] }))
      === JSON.stringify({ a: { b: EXPIRES.toISOString() }, c: [EXPIRES.toISOString()] }));
  check('an undefined property is omitted, as JSON.stringify (and so jsonb) omits it',
    !('gone' in normalizeAuditDetail({ gone: undefined, kept: 1 })) && canonicalJson(normalizeAuditDetail({ gone: undefined, kept: 1 })) === '{"kept":1}');
  check('-0 becomes 0', Object.is(normalizeAuditDetail({ z: -0 }).z, 0));
  check('null/undefined detail is {}', canonicalJson(normalizeAuditDetail(null)) === '{}' && canonicalJson(normalizeAuditDetail(undefined)) === '{}');
  const proto = normalizeAuditDetail(JSON.parse('{"__proto__":{"x":1},"y":2}'));
  check('a __proto__ key from a parsed body stays an own key (hash and store agree)',
    Object.prototype.hasOwnProperty.call(proto, '__proto__') && JSON.stringify(proto) === '{"__proto__":{"x":1},"y":2}');
  check('a prototype-less object is accepted', normalizeAuditDetail(Object.assign(Object.create(null), { a: 1 })).a === 1);
}

console.log('normalizeAuditDetail / canonicalJson: refuse what has no single JSON form');
class Card { constructor() { this.x = 1; } }
const refused = {
  bigint: { v: 10n },
  Map: { v: new Map([['a', 1]]) },
  Set: { v: new Set([1]) },
  Buffer: { v: Buffer.from('ab') },
  Uint8Array: { v: new Uint8Array([1]) },
  'class instance': { v: new Card() },
  'object with toJSON via a class': { v: new URL('https://example.invalid/') },
  RegExp: { v: /x/ },
  'boxed string': { v: new String('x') },
  function: { v: () => 1 },
  symbol: { v: Symbol('s') },
  'invalid Date': { v: new Date('nope') },
  NaN: { v: NaN },
  Infinity: { v: Infinity },
  'undefined array slot': { v: [1, undefined] },
};
for (const [name, detail] of Object.entries(refused)) {
  check(`normalizeAuditDetail throws on a ${name}`, throws(() => normalizeAuditDetail(detail)));
}
const cyc = { a: 1 }; cyc.self = cyc;
check('normalizeAuditDetail throws on a cycle (not a stack overflow swallowed elsewhere)', throws(() => normalizeAuditDetail(cyc)));
check('normalizeAuditDetail refuses a non-object detail', throws(() => normalizeAuditDetail([1])) && throws(() => normalizeAuditDetail('x')) && throws(() => normalizeAuditDetail(new Date())));
check('the error names the path', (() => { try { normalizeAuditDetail({ a: { b: new Map() } }); return false; } catch (e) { return /detail\.a\.b/.test(e.message); } })());
check('canonicalJson itself now throws on a Date instead of hashing {}', throws(() => canonicalJson({ expires_at: new Date() })));
check('canonicalJson throws on a Map, a Buffer and a class instance',
  throws(() => canonicalJson(new Map())) && throws(() => canonicalJson(Buffer.from('a'))) && throws(() => canonicalJson(new Card())));

console.log('new rows: a Date field hashes as its ISO string and verifies');
{
  const r1 = writeRow({ seq: 1, prevHash: null, detail: cardDetail(), writer: 'new' });
  const rep = verifyAuditChain(TENANT, [r1], 1, null);
  check('a new card.issue row verifies ok, as v2', rep.ok && rep.v2 === 1 && rep.legacy.length === 0, JSON.stringify(rep));
  check('its hash commits to the ISO expiry (v2 over the stored row)',
    verifyAuditRowHash(rowInput(r1), r1.hash, { allowLegacy: false }).status === 'ok');

  const tampered = { ...r1, detail: { ...r1.detail, expires_at: '2099-12-31T23:59:59.123Z' } };
  const t = verifyAuditChain(TENANT, [tampered], 1, null);
  check('a tampered expiry on a new row is a break', !t.ok && t.broken?.seq === 1, JSON.stringify(t.broken));
  check('and it is not excused as legacy even though the legacy window is open for that first row',
    t.legacy.length === 0);
}

console.log('legacy rows: reported as legacy, not ok and not tamper');
{
  const r1 = writeRow({ seq: 1, prevHash: null, action: 'issue.read', detail: { note: 'before' }, writer: 'old' });
  const r2 = writeRow({ seq: 2, prevHash: r1.hash, detail: cardDetail(), writer: 'old' });
  const r3 = writeRow({ seq: 3, prevHash: r2.hash, action: 'issue.read', detail: { note: 'after' }, writer: 'old' });
  const rep = verifyAuditChain(TENANT, [r1, r2, r3], 1, null);
  check('the chain walks to the end', rep.ok && rep.lastSeq === 3, JSON.stringify(rep.broken));
  check('the card.issue row is legacy, naming expires_at',
    rep.legacy.length === 1 && rep.legacy[0].seq === 2 && rep.legacy[0].fields.join() === 'expires_at', JSON.stringify(rep.legacy));
  check('legacy rows are counted apart from verified ones', rep.v1 === 2 && rep.v2 === 0);

  for (const [field, value] of [['operator', 'mallory'], ['authority', 'admin'], ['scope_actions', ['deploy', 'restart', 'drop']]]) {
    const bad = { ...r2, detail: { ...r2.detail, [field]: value } };
    const b = verifyAuditChain(TENANT, [r1, bad, r3], 1, null);
    check(`a legacy row with ${field} tampered is a break, not legacy`, !b.ok && b.broken?.seq === 2 && b.legacy.length === 0, JSON.stringify(b.broken));
  }
  const badAction = verifyAuditChain(TENANT, [r1, { ...r2, action: 'card.revoke' }, r3], 1, null);
  check('a legacy row with a non-detail field tampered is a break', !badAction.ok && badAction.broken?.seq === 2);
  const movedExpiry = verifyAuditChain(TENANT, [r1, { ...r2, detail: { ...r2.detail, expires_at: '2099-01-01T00:00:00.000Z' } }, r3], 1, null);
  check('documented limit: the legacy field itself was never hashed, so editing it reads as legacy, not tamper',
    movedExpiry.ok && movedExpiry.legacy.length === 1);
  const toNonDate = verifyAuditChain(TENANT, [r1, { ...r2, detail: { ...r2.detail, expires_at: 'never' } }, r3], 1, null);
  check('but replacing it with something that is not a toISOString() string is a break', !toNonDate.ok && toNonDate.broken?.seq === 2);

  // A row that had BOTH a Date and an ISO string that was already a string:
  // only the Date was hashed as {}, so only it is named.
  const mixed = writeRow({ seq: 1, prevHash: null, detail: { was_date: EXPIRES, was_string: '2026-01-01T00:00:00.000Z' }, writer: 'old' });
  const m = verifyAuditChain(TENANT, [mixed], 1, null);
  check('with two ISO-looking fields, only the one that was a Date is named', m.ok && m.legacy[0]?.fields.join() === 'was_date', JSON.stringify(m.legacy));
  const nested = writeRow({ seq: 1, prevHash: null, detail: { superseded: { expires_at: EXPIRES }, list: [EXPIRES] }, writer: 'old' });
  const n = verifyAuditChain(TENANT, [nested], 1, null);
  check('nested and array Dates are named by path', n.ok && [...n.legacy[0].fields].sort().join() === 'list[0],superseded.expires_at', JSON.stringify(n.legacy));
}

console.log('the legacy gate: closed by the first v2 row');
{
  const r1 = writeRow({ seq: 1, prevHash: null, detail: cardDetail(), writer: 'old' });
  const r2 = writeRow({ seq: 2, prevHash: r1.hash, action: 'issue.read', detail: { note: 'upgraded' }, writer: 'new' });
  const r3 = writeRow({ seq: 3, prevHash: r2.hash, detail: cardDetail(), writer: 'old' });
  const ok = verifyAuditChain(TENANT, [r1, r2], 1, null);
  check('legacy before the first v2 row is accepted as legacy', ok.ok && ok.legacy.length === 1 && ok.legacyClosedAt === 2);
  const after = verifyAuditChain(TENANT, [r1, r2, r3], 1, null);
  check('a legacy-shaped row after a v2 row is a break', !after.ok && after.broken?.seq === 3 && /legacy path is closed/.test(after.broken.reason), JSON.stringify(after.broken));
  const r3v1 = writeRow({ seq: 3, prevHash: r2.hash, action: 'issue.read', detail: { note: 'old instance mid-deploy' }, writer: 'old' });
  const mixedDeploy = verifyAuditChain(TENANT, [r1, r2, r3v1], 1, null);
  check('a strict v1 row after v2 (an old instance during a rolling deploy) still verifies', mixedDeploy.ok && mixedDeploy.v1 === 1);
}

console.log('chain checks still hold');
{
  const r1 = writeRow({ seq: 1, prevHash: null, detail: { a: 1 }, writer: 'new' });
  const r2 = writeRow({ seq: 2, prevHash: r1.hash, detail: { a: 2 }, writer: 'new' });
  check('a gap is a break', !verifyAuditChain(TENANT, [r1, { ...r2, seq: 3 }], 1, null).ok);
  check('a wrong prev_hash is a break', !verifyAuditChain(TENANT, [r1, { ...r2, prev_hash: 'x' }], 1, null).ok);
  check('a clean v2 chain is ok', verifyAuditChain(TENANT, [r1, r2], 1, null).ok);
  check('a row whose detail has no ISO field and does not match is a plain mismatch',
    verifyAuditRowHash(rowInput({ ...r1, detail: { a: 9 } }), r1.hash, { allowLegacy: true }).status === 'mismatch');
}

function rowInput(r) {
  return {
    tenant: TENANT, seq: r.seq, at: r.at, actor: { id: r.actor_id, handle: r.actor_handle, kind: r.actor_kind },
    action: r.action, object: { type: r.object_type, id: r.object_id }, project: r.project_key, room: r.room_key,
    request_id: r.request_id, detail: r.detail, prev_hash: r.prev_hash,
  };
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
