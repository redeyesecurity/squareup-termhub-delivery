#!/usr/bin/env node
/**
 * Inference gate lineage, asserted with no database (SQ-1516, part of SQ-1513).
 *
 * WHY EVERY CASE HERE IS A SILENT FAILURE.
 *
 * Lineage is read by a person deciding whether to trust a result, and every way
 * of getting it wrong reads as fine:
 *
 * - A validator that DROPS an unknown key stores `{model}` for a writer who
 *   sent `{modle}` and the lineage reads as complete. Refused, not dropped.
 * - A digest that does not cover the body lets the text be edited under a
 *   lineage that still verifies. A digest that does not cover the lineage lets
 *   the claim be rewritten under a body that still verifies.
 * - A digest built with JSON.stringify instead of canonicalJson changes with
 *   key order, so an honest verifier rebuilding it from a row reads tampering
 *   that never happened.
 * - A verifier that re-normalises before hashing (trims) reports a tampered
 *   " model" as untouched.
 * - An agent write with no lineage that reads as `not_applicable` instead of
 *   `undeclared` hides exactly the gap the gate exists to show.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const {
  LINEAGE_VERSION, INVALID_LINEAGE_CODE, LINEAGE_LIMITS,
  parseLineage, contentSha256, lineageDigest, lineageRecord, verifyLineage,
} = await import(pathToFileURL(join(root, 'src/lib/lineage.ts')).href);
const { canonicalJson } = await import(pathToFileURL(join(root, 'src/lib/audit-chain.ts')).href);

let failures = 0;
const ok = (cond, what) => {
  if (!cond) { failures++; console.error(`FAIL ${what}`); } else { console.log(`ok   ${what}`); }
};
const eq = (a, b, what) => ok(Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b),
  `${what}${Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b) ? '' : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);
const refused = (raw, what) => {
  const p = parseLineage(raw, 'agent');
  ok(p.ok === false && p.code === INVALID_LINEAGE_CODE, `refused: ${what}`);
};

const good = { model: 'claude-opus', model_version: '5.5', task: 'SQ-1516', read: ['SQ-1513', 'redeyesecurity/redeye_squareup#337'] };

// --- absence ---------------------------------------------------------------
eq(parseLineage(undefined, 'agent'), { ok: true, state: 'undeclared', lineage: null }, 'agent with no lineage is undeclared');
eq(parseLineage(null, 'agent'), { ok: true, state: 'undeclared', lineage: null }, 'agent with null lineage is undeclared');
eq(parseLineage(undefined, 'human'), { ok: true, state: 'not_applicable', lineage: null }, 'person with no lineage is not_applicable');

// --- validation ------------------------------------------------------------
const p = parseLineage(good, 'agent');
eq(p, { ok: true, state: 'declared', lineage: good }, 'a well-formed lineage is declared and kept whole');
eq(parseLineage({ model: '  m  ', task: ' t ' }, 'agent'),
  { ok: true, state: 'declared', lineage: { model: 'm', model_version: null, task: 't', read: [] } },
  'optional fields normalise to explicit null / empty, strings trimmed');
eq(parseLineage({ model: 'm', task: 't' }, 'human').ok, true, 'a person may declare lineage too');

refused({ modle: 'm', model: 'm', task: 't' }, 'unknown key (a typo is not dropped)');
refused({ task: 't' }, 'missing model');
refused({ model: 'm' }, 'missing task');
refused({ model: '   ', task: 't' }, 'blank model');
refused({ model: 7, task: 't' }, 'non-string model');
refused({ model: 'm\nforged line', task: 't' }, 'control character in model');
refused({ model: 'm', task: 't', model_version: 3 }, 'non-string model_version');
refused({ model: 'x'.repeat(LINEAGE_LIMITS.model + 1), task: 't' }, 'model over the limit');
refused({ model: 'm', task: 'x'.repeat(LINEAGE_LIMITS.task + 1) }, 'task over the limit');
refused({ model: 'm', task: 't', read: 'SQ-1' }, 'read not an array');
refused({ model: 'm', task: 't', read: ['ok', ''] }, 'empty read entry');
refused({ model: 'm', task: 't', read: Array.from({ length: LINEAGE_LIMITS.readItems + 1 }, (_, i) => `r${i}`) }, 'too many read entries');
refused({ model: 'm', task: 't', read: ['x'.repeat(LINEAGE_LIMITS.readItem + 1)] }, 'read entry over the limit');
refused(['m', 't'], 'array instead of object');
refused('claude', 'string instead of object');
ok(parseLineage({ model: 'x'.repeat(LINEAGE_LIMITS.model), task: 't' }, 'agent').ok, 'model exactly at the limit is accepted');

// --- digest ----------------------------------------------------------------
const body = 'Looks merge-ready: tests green on 6bb7eb1.';
eq(contentSha256(body), createHash('sha256').update(body, 'utf8').digest('hex'), 'content hash is plain sha256 of the UTF-8 body');
const lin = p.lineage;
const d = lineageDigest(lin, contentSha256(body));
eq(d, createHash('sha256').update(canonicalJson({ v: LINEAGE_VERSION, lineage: lin, content_sha256: contentSha256(body) }), 'utf8').digest('hex'),
  'digest is sha256 over canonicalJson({v, lineage, content_sha256})');
const reordered = { read: lin.read, task: lin.task, model_version: lin.model_version, model: lin.model };
eq(lineageDigest(reordered, contentSha256(body)), d, 'digest ignores key order (canonical, not JSON.stringify)');
ok(lineageDigest(lin, contentSha256(body + ' ')) !== d, 'digest covers the body');
ok(lineageDigest({ ...lin, model: 'other' }, contentSha256(body)) !== d, 'digest covers the model');
ok(lineageDigest({ ...lin, read: [...lin.read].reverse() }, contentSha256(body)) !== d, 'digest covers read order');

// --- record + verify -------------------------------------------------------
const rec = lineageRecord(p, body);
eq(rec.lineage_state, 'declared', 'record carries the state');
eq(rec.lineage_digest, d, 'record carries the digest');
eq(verifyLineage(rec, body), { ok: true, state: 'declared' }, 'an untouched record verifies');
eq(verifyLineage(rec, body + '!'), { ok: false, reason: 'body_changed' }, 'an edited body is caught');
eq(verifyLineage({ ...rec, lineage: { ...lin, model: 'gpt' } }, body), { ok: false, reason: 'lineage_changed' }, 'a rewritten model is caught');
eq(verifyLineage({ ...rec, lineage: { ...lin, model: ` ${lin.model}` } }, body), { ok: false, reason: 'lineage_changed' },
  'a whitespace-only rewrite is caught (no re-normalising before hashing)');
eq(verifyLineage({ ...rec, lineage: { ...lin, extra: 'x' } }, body), { ok: false, reason: 'lineage_changed' }, 'an added field is caught');
eq(verifyLineage({ ...rec, lineage_digest: 'f'.repeat(64) }, body), { ok: false, reason: 'lineage_changed' }, 'a swapped digest is caught');
eq(verifyLineage({ ...rec, lineage_digest: null }, body), { ok: false, reason: 'malformed' }, 'a declared record with no digest is malformed');

const und = lineageRecord(parseLineage(undefined, 'agent'), body);
eq(und, { lineage_state: 'undeclared', lineage: null, content_sha256: contentSha256(body), lineage_digest: null }, 'undeclared record still binds the body');
eq(verifyLineage(und, body), { ok: true, state: 'undeclared' }, 'undeclared verifies as undeclared, never as declared');
eq(verifyLineage({ ...und, lineage: lin }, body), { ok: false, reason: 'lineage_changed' }, 'a lineage grafted onto an undeclared record is caught');
eq(verifyLineage({ ...und, lineage_state: 'declared' }, body), { ok: false, reason: 'malformed' }, 'flipping undeclared to declared is caught');
eq(verifyLineage(null, body), { ok: false, reason: 'malformed' }, 'no record is malformed');
eq(verifyLineage({ ...rec, lineage_state: 'trusted' }, body), { ok: false, reason: 'malformed' }, 'an unknown state is malformed');

// --- the route uses it -----------------------------------------------------
// Pinned against the source: the gate is only real if the write path calls it
// BEFORE the insert and puts the record into the hash-chained audit detail.
const route = readFileSync(join(root, 'src/app/api/v1/issues/[key]/comments/route.ts'), 'utf8');
const post = route.slice(route.indexOf('export async function POST'));
const iParse = post.indexOf('parseLineage(');
// The insert is model.ts's addComment since #443 (shared with dispatch).
const iInsert = post.indexOf('await addComment(');
ok(iParse > 0 && iInsert > 0 && iParse < iInsert, 'comments POST validates lineage before inserting the comment');
ok(/if \(!parsedLineage\.ok\) return fail\(400, parsedLineage\.code/.test(post), 'comments POST refuses an invalid lineage with its code');
ok(/action: 'comment\.create'[\s\S]{0,200}detail: \{ issue_key: issue\.key, \.\.\.lineage \}/.test(post), 'comment.create audit detail carries the lineage record');
const model = readFileSync(join(root, 'src/lib/model.ts'), 'utf8');
const addCommentFn = model.slice(model.indexOf('export async function addComment('), model.indexOf('\n}\n', model.indexOf('export async function addComment(')));
ok(/await addComment\(\{[\s\S]{0,160}payload: \{ \.\.\.lineage \}/.test(post)
  && /insert into squareup\.comments/.test(addCommentFn)
  && /kind: 'issue\.commented',[\s\S]{0,120}\.\.\.\(input\.payload/.test(addCommentFn),
  'issue.commented event carries the lineage record');

if (failures) {
  console.error(`\n${failures} lineage assertion(s) failed`);
  process.exit(1);
}
console.log('\nlineage: all assertions passed');
