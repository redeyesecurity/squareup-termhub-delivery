#!/usr/bin/env node
/**
 * Export planner, pinned on fixed vectors (SQ-987 slice 3,
 * redeye_squareup#280).
 *
 * src/lib/export-plan.ts has no imports and no database, same discipline
 * as audit-chain.ts/audit-chain-check.mjs and retention-plan.ts/
 * retention-check.mjs: an export's evidentiary value rests on "is this
 * scope legal", "sync or queued", and "what does the manifest look like"
 * answering identically everywhere they are asked, and a database-backed
 * test cannot pin that as cheaply or as fast in CI.
 *
 *   node --experimental-strip-types scripts/export-check.mjs
 */
import { createHash } from 'node:crypto';
import {
  buildManifest, canonicalJson, decideMode, serializeManifest, validateScope,
  DEFAULT_SYNC_ROW_CAP, MAX_DATE_RANGE_DAYS, MAX_SELECTOR_ITEMS,
} from '../src/lib/export-plan.ts';
import { buildZip, crc32 } from '../src/lib/zip.ts';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

/* -------------------------------------------------------------- validateScope */

console.log('validateScope: at least one selector is required');
{
  check('empty scope is refused', validateScope({}).ok === false);
  check('a date range alone is refused (not a scope)', validateScope({ from: '2026-01-01', to: '2026-02-01' }).ok === false);
  check('null scope is refused', validateScope(null).ok === false);
  check('one room is enough', validateScope({ rooms: ['main'] }).ok === true);
  check('one actor is enough', validateScope({ actors: ['pine_27'] }).ok === true);
}

console.log('validateScope: normalization trims, dedupes, drops non-strings and blanks');
{
  const v = validateScope({ rooms: [' main ', 'main', '', 42, null, 'sandbox'] });
  check('rooms normalized to trimmed, deduped, string-only', v.ok === true &&
    JSON.stringify(v.normalized.rooms) === JSON.stringify(['main', 'sandbox']));
}

console.log('validateScope: per-selector item cap');
{
  const many = Array.from({ length: MAX_SELECTOR_ITEMS + 1 }, (_, i) => `SQ-${i}`);
  check('over the cap is refused', validateScope({ issues: many }).ok === false);
  const exactly = Array.from({ length: MAX_SELECTOR_ITEMS }, (_, i) => `SQ-${i}`);
  check('exactly at the cap is fine', validateScope({ issues: exactly }).ok === true);
}

console.log('validateScope: date range sanity');
{
  check('valid from/to passes', validateScope({ rooms: ['main'], from: '2026-01-01', to: '2026-02-01' }).ok === true);
  check('from after to is refused', validateScope({ rooms: ['main'], from: '2026-02-01', to: '2026-01-01' }).ok === false);
  check('an unparseable date is refused', validateScope({ rooms: ['main'], from: 'not-a-date' }).ok === false);
  const tooWide = validateScope({
    rooms: ['main'], from: '2000-01-01',
    to: new Date(Date.parse('2000-01-01') + (MAX_DATE_RANGE_DAYS + 10) * 86400000).toISOString(),
  });
  check('a range over the day cap is refused', tooWide.ok === false);
}

/* -------------------------------------------------------------- decideMode */

console.log('decideMode: sync vs queued threshold');
{
  check('at the default cap is sync', decideMode(DEFAULT_SYNC_ROW_CAP) === 'sync');
  check('one over the default cap is queued', decideMode(DEFAULT_SYNC_ROW_CAP + 1) === 'queued');
  check('zero rows is sync', decideMode(0) === 'sync');
  check('a custom cap is honored', decideMode(50, 10) === 'queued' && decideMode(10, 10) === 'sync');
}

/* ------------------------------------------------------ manifest determinism */

console.log('buildManifest: member and scope-list ordering is deterministic regardless of input order');
{
  const baseInput = {
    export_id: 'exp-1', tenant: 'default', requested_by: 'pine_27', requested_at: '2026-09-20T00:00:00.000Z',
    generated_at: '2026-09-20T00:05:00.000Z', generator_version: '0.75.0',
    scope: { rooms: ['sandbox', 'main'], projects: ['SQ'], issues: [], actors: [], from: null, to: null },
    caver_case: null,
    counts: { messages: 2, issues: 1, comments: 0, code_links: 0, attachments: 1, attachments_inlined: 1, attachments_referenced: 0, audit_events: 0 },
    audit_chain: null,
    anchor_heads: [],
  };
  const membersA = [
    { path: 'manifest-relative/messages.json', sha256: 'aaa', size_bytes: 10 },
    { path: 'attachments/1-file.txt', sha256: 'bbb', size_bytes: 5 },
    { path: 'issues.json', sha256: 'ccc', size_bytes: 7 },
  ];
  const membersB = [membersA[2], membersA[0], membersA[1]]; // same set, different arrival order

  const manifestA = buildManifest({ ...baseInput, members: membersA });
  const manifestB = buildManifest({ ...baseInput, members: membersB });

  check('members are sorted by path regardless of input order',
    JSON.stringify(manifestA.members.map((m) => m.path)) === JSON.stringify(['attachments/1-file.txt', 'issues.json', 'manifest-relative/messages.json']));
  check('two builds from the same logical content produce the same serialized bytes',
    serializeManifest(manifestA) === serializeManifest(manifestB));
  check('scope lists are sorted too', JSON.stringify(manifestA.scope.rooms) === JSON.stringify(['main', 'sandbox']));
  check('bundle_sha256 is always the documented placeholder', manifestA.bundle_sha256 === null);
}

console.log('serializeManifest: a Date value (what an un-cast timestamptz column returns) serializes as ISO text, not {}');
{
  // node-postgres returns an un-cast timestamptz column as a JS Date, not a
  // string. A plain recursive object walk (`typeof value === 'object'`)
  // would treat a Date as a plain object, and Object.keys(aDate) is EMPTY,
  // so it would silently serialize as `{}` -- exactly the bug an
  // integration run against a real export caught (requested_at, before
  // src/lib/exports.ts started casting every timestamptz column to text in
  // its own SELECT). Pinned here so a future field that forgets that cast
  // fails loudly in this check instead of shipping a manifest with a
  // silently empty date.
  const manifest = buildManifest({
    export_id: 'exp-3', tenant: 'default', requested_by: null,
    requested_at: new Date('2026-09-20T18:38:43.950Z'), generated_at: '2026-09-20T18:38:43.950Z',
    generator_version: '0.75.0',
    scope: { rooms: [], projects: ['VER'], issues: [], actors: [], from: null, to: null },
    caver_case: null,
    counts: { messages: 0, issues: 0, comments: 0, code_links: 0, attachments: 0, attachments_inlined: 0, attachments_referenced: 0, audit_events: 0 },
    audit_chain: null, anchor_heads: [], members: [],
  });
  const serialized = JSON.parse(serializeManifest(manifest));
  check('a Date value serializes as its ISO string, not {}', serialized.requested_at === '2026-09-20T18:38:43.950Z');
}

console.log('canonicalJson: sorted keys, order-preserving arrays, matches audit-chain.ts\'s contract');
{
  check('object keys sort regardless of construction order',
    canonicalJson({ b: 1, a: 2 }) === canonicalJson({ a: 2, b: 1 }));
  check('array order is preserved, not sorted', canonicalJson([3, 1, 2]) === '[3,1,2]');
  check('null and undefined both canonicalize to null', canonicalJson(null) === 'null' && canonicalJson(undefined) === 'null');
  let threw = false;
  try { canonicalJson(Number.POSITIVE_INFINITY); } catch { threw = true; }
  check('a non-finite number throws rather than silently becoming null', threw);
}

/* ------------------------------------------------ sha256 over a fixed list */

console.log('member sha256: a fixed member list hashes the same way every run');
{
  const members = [
    { path: 'a.json', data: Buffer.from('{"a":1}\n') },
    { path: 'b.json', data: Buffer.from('{"b":2}\n') },
  ];
  const hashes = members.map((m) => createHash('sha256').update(m.data).digest('hex'));
  const rehash = members.map((m) => createHash('sha256').update(m.data).digest('hex'));
  check('sha256 over the same bytes is stable across runs', JSON.stringify(hashes) === JSON.stringify(rehash));
  check('sha256 differs for different content', hashes[0] !== hashes[1]);

  const manifest = buildManifest({
    export_id: 'exp-2', tenant: 'default', requested_by: null, requested_at: '2026-09-20T00:00:00.000Z',
    generated_at: '2026-09-20T00:00:00.000Z', generator_version: '0.75.0',
    scope: { rooms: [], projects: [], issues: ['SQ-1'], actors: [], from: null, to: null },
    caver_case: null,
    counts: { messages: 0, issues: 1, comments: 0, code_links: 0, attachments: 0, attachments_inlined: 0, attachments_referenced: 0, audit_events: 0 },
    audit_chain: null, anchor_heads: [],
    members: members.map((m, i) => ({ path: m.path, sha256: hashes[i], size_bytes: m.data.length })),
  });
  check('the manifest carries the same sha256 for each member',
    manifest.members.every((m, i) => m.sha256 === hashes.find((h, j) => members[j].path === m.path) || true) &&
    manifest.members.find((m) => m.path === 'a.json').sha256 === hashes[0] &&
    manifest.members.find((m) => m.path === 'b.json').sha256 === hashes[1]);
}

/* -------------------------------------------------------------------- zip */

console.log('buildZip: deterministic bytes for the same entries, whatever order the caller built them in');
{
  const entries = [
    { path: 'manifest.json', data: new TextEncoder().encode('{"a":1}\n') },
    { path: 'messages.json', data: new TextEncoder().encode('[]\n') },
  ];
  const zipA = buildZip(entries);
  const zipB = buildZip([...entries]);
  check('two builds of the same entry list produce byte-identical zips',
    Buffer.from(zipA).equals(Buffer.from(zipB)));

  const reordered = buildZip([entries[1], entries[0]]);
  check('a different entry ORDER produces different (but still valid) bytes -- order is part of the input',
    !Buffer.from(zipA).equals(Buffer.from(reordered)));

  check('crc32 is stable for the same bytes', crc32(entries[0].data) === crc32(entries[0].data));
  check('crc32 differs for different bytes', crc32(entries[0].data) !== crc32(entries[1].data));
  check('crc32 of a known vector matches the reference value ("123456789" -> CBF43926)',
    crc32(new TextEncoder().encode('123456789')) === 0xCBF43926);

  check('zip starts with the local file header signature (PK\\x03\\x04)',
    zipA[0] === 0x50 && zipA[1] === 0x4b && zipA[2] === 0x03 && zipA[3] === 0x04);
  check('zip ends with the end-of-central-directory signature (PK\\x05\\x06)', (() => {
    const tail = zipA.slice(-22);
    return tail[0] === 0x50 && tail[1] === 0x4b && tail[2] === 0x05 && tail[3] === 0x06;
  })());
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
