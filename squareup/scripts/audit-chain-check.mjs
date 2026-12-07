#!/usr/bin/env node
/**
 * Audit chain canonicalisation and hash, pinned on fixed vectors (SQ-987
 * slice 1, redeye_squareup#272).
 *
 * The whole chain's integrity rests on `computeAuditHash` producing the SAME
 * hash for the SAME logical row every time, from any call site: recordAudit
 * building the object once, live, and scripts/audit-verify.mjs rebuilding it
 * from a fetched database row. A key-order dependency, a locale-sensitive
 * number format, or a canonicalisation that treats `undefined` and `null`
 * differently would all pass a casual test and still let two honest
 * observers of the same row compute different hashes for it, which reads
 * exactly like tampering to `audit-verify.mjs`. Pinned here with no database
 * and no network, same discipline as caver-alert-check.mjs.
 *
 *   node --experimental-strip-types scripts/audit-chain-check.mjs
 */
import { AUDIT_HASH_VERSION, canonicalJson, computeAuditHash } from '../src/lib/audit-chain.ts';

// sha256 of the literal canonical string below, computed outside this code
// path, so the v2 vector does not just restate computeAuditHash:
// {"action":"issue.read","actor":{"handle":"matt","id":"a1","kind":"human"},
//  "at":"2026-09-20T12:00:00.000Z","detail":{"note":"first row"},
//  "object":{"id":"SQ-987","type":"issue"},"prev_hash":null,"project":"SQ",
//  "request_id":"req-1","room":null,"seq":1,"tenant":"default","v":2}
const V2_ROW1 = 'd4463b178dde09c936f65d9167c0978c07f352dc1390b812e66cfb7ab75611e7';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

console.log('canonicalJson: key order');
check('object keys sort regardless of insertion order',
  canonicalJson({ b: 1, a: 2, c: { y: 1, x: 2 } }) === canonicalJson({ c: { x: 2, y: 1 }, a: 2, b: 1 }));
check('the sorted form is what actually gets produced',
  canonicalJson({ b: 1, a: 2, c: { y: 1, x: 2 } }) === '{"a":2,"b":1,"c":{"x":2,"y":1}}');

console.log('canonicalJson: arrays keep order');
check('array element order is preserved, not sorted', canonicalJson([3, 1, 2]) === '[3,1,2]');
check('arrays of objects sort each object independently',
  canonicalJson([{ b: 1, a: 2 }]) === '[{"a":2,"b":1}]');

console.log('canonicalJson: null/undefined');
check('null canonicalises to the literal null', canonicalJson(null) === 'null');
check('undefined canonicalises the same as null (never dropped silently)', canonicalJson(undefined) === 'null');
check('a null VALUE inside an object is kept, not dropped', canonicalJson({ a: null }) === '{"a":null}');

console.log('canonicalJson: rejects what would let two inputs collide');
check('a non-finite number throws rather than serialising as null', (() => {
  try { canonicalJson({ a: Infinity }); return false; } catch { return true; }
})());
check('NaN throws for the same reason', (() => {
  try { canonicalJson(NaN); return false; } catch { return true; }
})());
check('a function throws rather than being dropped like JSON.stringify would', (() => {
  try { canonicalJson({ a: () => {} }); return false; } catch { return true; }
})());

console.log('computeAuditHash: pinned vectors');
const row1 = {
  tenant: 'default', seq: 1, at: '2026-09-20T12:00:00.000Z',
  actor: { id: 'a1', handle: 'matt', kind: 'human' },
  action: 'issue.read', object: { type: 'issue', id: 'SQ-987' },
  project: 'SQ', room: null, request_id: 'req-1',
  detail: { note: 'first row' }, prev_hash: null,
};
check('sha256 is 64 hex characters', /^[0-9a-f]{64}$/.test(computeAuditHash(row1)));
// Version 1 is the pre-0.106.1 form (#464). These two vectors are the ones
// pinned since slice 1: every row already written must keep recomputing to
// exactly them, or the verifier would call the whole existing chain broken.
check('row 1 hashes to the pinned value (v1)', computeAuditHash(row1, 1) === 'bf7781589a69c625fd1efedff48bacddd38e27f0b667bd6920bad93f0461c8d7',
  computeAuditHash(row1, 1));

const row2v1 = {
  ...row1, seq: 2, prev_hash: computeAuditHash(row1, 1),
  action: 'issue.update', detail: { fields: ['title', 'status'] },
};
check('row 2 (chained to row 1) hashes to the pinned value (v1)',
  computeAuditHash(row2v1, 1) === '89dfc92c6bface9910ee0b5df5ea5b61d31a048c70d6d8668f2d970c0d229c28',
  computeAuditHash(row2v1, 1));

console.log('computeAuditHash: v2 (from 0.106.1, #464)');
check('the default version is 2', AUDIT_HASH_VERSION === 2 && computeAuditHash(row1) === computeAuditHash(row1, 2));
check('v2 differs from v1 for the same fields (the version tag is inside the hash)',
  computeAuditHash(row1, 2) !== computeAuditHash(row1, 1));
check('row 1 hashes to the pinned value (v2)',
  computeAuditHash(row1) === V2_ROW1, computeAuditHash(row1));
check('an unknown version is refused, not silently hashed as something else',
  (() => { try { computeAuditHash(row1, 3); return false; } catch { return true; } })());

const row2 = {
  ...row1, seq: 2, prev_hash: computeAuditHash(row1),
  action: 'issue.update', detail: { fields: ['title', 'status'] },
};

console.log('computeAuditHash: determinism and sensitivity');
check('the same input hashes the same every time', computeAuditHash(row1) === computeAuditHash({ ...row1 }));
check('field order on the input object does not matter (the object itself is not canonicalised by insertion)',
  computeAuditHash(row1) === computeAuditHash({
    prev_hash: row1.prev_hash, detail: row1.detail, request_id: row1.request_id, room: row1.room,
    project: row1.project, object: row1.object, action: row1.action, actor: row1.actor, at: row1.at,
    seq: row1.seq, tenant: row1.tenant,
  }));
check('a different tenant hashes differently', computeAuditHash(row1) !== computeAuditHash({ ...row1, tenant: 'other' }));
check('a different seq hashes differently', computeAuditHash(row1) !== computeAuditHash({ ...row1, seq: 2 }));
check('a different action hashes differently', computeAuditHash(row1) !== computeAuditHash({ ...row1, action: 'issue.delete' }));
check('a different actor hashes differently',
  computeAuditHash(row1) !== computeAuditHash({ ...row1, actor: { ...row1.actor, id: 'a2' } }));
check('a different detail hashes differently', computeAuditHash(row1) !== computeAuditHash({ ...row1, detail: { note: 'tampered' } }));
check('a different prev_hash hashes differently (this is what makes the chain a chain)',
  computeAuditHash(row2) !== computeAuditHash({ ...row2, prev_hash: 'deadbeef' }));
check('null vs the string "null" for a field do not collide',
  computeAuditHash({ ...row1, room: null }) !== computeAuditHash({ ...row1, room: 'null' }));

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
