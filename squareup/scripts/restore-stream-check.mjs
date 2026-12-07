/**
 * The restore path must not build the dump as a JS string (#185).
 *
 * Backups stopped verifying for 25 consecutive hours because `restoreIntoSchema`
 * materialised the gunzipped dump with `.toString('utf8')`, and ordinary growth
 * carried it past Node's 512 MB string ceiling. The artefacts were fine. The
 * tooling that opens them was not, and `restore.mjs` and `restore-drill.mjs`
 * share that function, so nothing could have restored from the bucket that day.
 *
 * There is no unit test framework here, so this is a check script like its
 * neighbours: `node scripts/restore-stream-check.mjs`, non-zero on failure.
 *
 * It asks three questions, and the third is the one the incident is about:
 *
 *   1. Does the streaming rewrite agree with the string rewrite, byte for byte,
 *      on the shapes a real dump contains?
 *   2. Does it still agree when the chunk boundaries fall in hostile places, in
 *      the middle of `squareup.` and in the middle of a UTF-8 code point?
 *   3. Does a dump LARGER than the string ceiling now round-trip, where the old
 *      code threw before it reached psql?
 *
 * Question 3 costs memory and a few seconds, so it is skipped with --fast for a
 * quick local loop. CI runs it whole, because a ceiling test that does not run
 * is the same as no ceiling test.
 */
import { createCipheriv, randomBytes } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { gzipSync } from 'node:zlib';

import { renameSchema, renameSchemaStream, restoreIntoSchema, writeDecryptedDump } from './lib/restore-schema.mjs';
import { withTempDir } from './lib/tmpdir.mjs';

const fast = process.argv.includes('--fast');
const failures = [];
const fail = (what, detail) => failures.push(`${what}\n    ${detail}`);
const ok = (what) => console.log(`  ok  ${what}`);

/** Drive the Transform over a fixed chunk size and collect the output. */
async function throughStream(text, chunkBytes) {
  const t = renameSchemaStream('squareup', 'scratch');
  const out = [];
  t.on('data', (c) => out.push(Buffer.from(c)));
  const done = new Promise((res, rej) => { t.on('end', res); t.on('error', rej); });
  const buf = Buffer.from(text, 'utf8');
  for (let i = 0; i < buf.length; i += chunkBytes) t.write(buf.subarray(i, i + chunkBytes));
  t.end();
  await done;
  return Buffer.concat(out).toString('utf8');
}

// A dump with every shape the rewriter has an opinion about. The COPY block is
// the one that matters most: a message body may legitimately contain the string
// `squareup.`, and rewriting it would corrupt user data rather than a schema
// reference. The last line deliberately has no trailing newline.
const FIXTURE = [
  '--',
  'CREATE SCHEMA squareup;',
  'SET search_path = squareup, public;',
  'ALTER SCHEMA squareup OWNER TO app;',
  'CREATE TABLE squareup.messages (id bigint, body text);',
  'COPY squareup.messages (id, body) FROM stdin;',
  '1\tsee squareup.issues for the ticket',
  '2\tSET search_path = squareup, public;',
  '3\tCREATE SCHEMA squareup;',
  '4\tnaïve café emoji \u{1F600} and a lone é',
  '\\.',
  'ALTER TABLE ONLY squareup.messages ADD CONSTRAINT pk PRIMARY KEY (id);',
  'COPY squareup.attachments (id, data) FROM stdin;',
  '9\t\\x0102',
  '\\.',
  "SELECT squareup.bump('squareup.messages');",
].join('\n');

const want = renameSchema(FIXTURE, 'squareup', 'scratch');

// The oracle has to be non-vacuous, or every comparison below passes on a
// rewriter that does nothing. Assert what it actually did before trusting it.
if (!want.includes('CREATE SCHEMA scratch;')) fail('oracle rewrites the schema keyword', 'it did not');
else if (!want.includes('scratch.messages (id, body) FROM stdin;')) fail('oracle rewrites qualified names', 'it did not');
else if (!want.includes('see squareup.issues for the ticket')) fail('oracle leaves COPY data alone', 'it rewrote inside a COPY block');
else if (!want.includes('2\tSET search_path = squareup, public;')) fail('oracle leaves COPY data alone', 'it rewrote search_path inside a COPY block');
else if (want.endsWith('\n')) fail('oracle preserves a missing trailing newline', 'it added one');
else ok('the string rewriter is doing the work the comparisons assume');

// 1 and 2: the same input at every chunk size, including one byte at a time.
// One byte is not a stunt: it puts a boundary between every pair of characters,
// so it covers mid-token and mid-code-point at once and is the cheapest way to
// say "no boundary changes the answer" rather than "these boundaries did not".
const sizes = [1, 2, 3, 7, 13, 64, 1024, Buffer.byteLength(FIXTURE, 'utf8') + 10];
for (const n of sizes) {
  const got = await throughStream(FIXTURE, n);
  if (got !== want) {
    fail(`stream rewrite matches the string rewrite at ${n}-byte chunks`,
      `first difference at offset ${[...got].findIndex((c, i) => c !== want[i])}`);
  }
}
if (!failures.length) ok(`stream and string agree at chunk sizes ${sizes.join(', ')}`);

// A boundary placed exactly inside the token, stated as its own case: the
// 1-byte pass covers it, and a reader looking for "is the split token handled"
// should find it named rather than have to reason about coverage.
{
  const cut = FIXTURE.indexOf('squareup.messages') + 4;
  const t = renameSchemaStream('squareup', 'scratch');
  const out = [];
  t.on('data', (c) => out.push(Buffer.from(c)));
  const done = new Promise((res) => t.on('end', res));
  const buf = Buffer.from(FIXTURE, 'utf8');
  t.write(buf.subarray(0, cut));
  t.write(buf.subarray(cut));
  t.end();
  await done;
  const got = Buffer.concat(out).toString('utf8');
  if (got !== want) fail('a chunk boundary inside "squareup." still rewrites', 'the split token was left unrewritten');
  else ok('a chunk boundary inside the token being rewritten');
}

// An empty dump, and one that is a single newline: the framing arithmetic is
// where a stream rewrite usually differs from split/join, and both edges are
// silent failures rather than errors.
for (const [name, text] of [['empty', ''], ['one newline', '\n'], ['no newline', 'SET search_path = squareup;']]) {
  const got = await throughStream(text, 1);
  const expect = renameSchema(text, 'squareup', 'scratch');
  if (got !== expect) fail(`framing matches for the ${name} dump`, `got ${JSON.stringify(got)} want ${JSON.stringify(expect)}`);
}
if (!failures.length) ok('framing matches on empty, newline-only and no-trailing-newline dumps');

// 3: the ceiling itself.
if (fast) {
  console.log('  ..  skipped the 512 MB round trip (--fast)');
} else {
  const CEILING = 0x1fffffe8; // Node's maximum string length, the error in #185.
  // One line repeated, so gzip keeps the artefact small and the plaintext is the
  // only large thing. The line carries a name to rewrite, so this exercises the
  // rename transform at size rather than a pass-through.
  const line = `INSERT INTO squareup.events VALUES ('${'x'.repeat(200)}');\n`;
  // Built as BUFFERS, concatenated. The obvious `line.repeat(n)` cannot work
  // here for the same reason the bug exists: a string that size is the thing
  // Node refuses to make. A Buffer has a far higher ceiling, which is why the
  // backup side (pg_dump to Buffer, gzip, encrypt) never hit this and only the
  // restore side did.
  const block = Buffer.from(line.repeat(5000), 'utf8');
  const blocks = Math.ceil((CEILING + 32 * 1024 * 1024) / block.length);
  const plain = Buffer.concat(Array.from({ length: blocks }, () => block));
  if (plain.length <= CEILING) {
    fail('the fixture is larger than the string ceiling', `built ${plain.length} bytes, need > ${CEILING}`);
  } else {
    // The premise, asserted rather than assumed: this buffer is one the OLD code
    // could not have turned into a string. Without this the test could pass on a
    // fixture that never reached the ceiling and prove nothing at all.
    let threw = '';
    try { plain.toString('utf8'); } catch (e) { threw = e.message; }
    if (!threw) {
      fail('the fixture reproduces the original failure', 'toString() succeeded, so this size is not the ceiling');
    } else if (!/longer than/.test(threw)) {
      fail('the fixture reproduces the original failure', `threw something else: ${threw}`);
    } else {
      const keyHex = randomBytes(32).toString('hex');
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
      const encrypted = Buffer.concat([iv, c.update(gzipSync(plain, { level: 1 })), c.final(), c.getAuthTag()]);
      await withTempDir('restore-stream-check-', async (dir) => {
        const dest = join(dir, 'dump.sql');
        await writeDecryptedDump({ encrypted, keyHex, destPath: dest, rename: { from: 'squareup', to: 'scratch' } });
        // NOT plain.length. The rename shortens every line by one byte, because
        // "squareup" is eight characters and "scratch" is seven, so a check for
        // equal sizes reads a correct restore as 2.4 MB of lost data. The first
        // version of this assertion did exactly that and failed the fix. The
        // arithmetic is stated rather than fudged: one byte per rewritten line,
        // and the trailing empty element after the final newline rewrites
        // nothing.
        const lines = blocks * 5000;
        const wantBytes = plain.length - lines;
        const size = statSync(dest).size;
        if (wantBytes <= CEILING) {
          fail('the OUTPUT is past the ceiling too', `${wantBytes} bytes is not > ${CEILING}`);
        } else if (size !== wantBytes) {
          fail('the whole dump reaches disk', `wrote ${size} bytes, want ${wantBytes} (${plain.length} in, ${lines} lines each one byte shorter)`);
        } else {
          // Read back the first line only. Reading the file into memory would
          // reintroduce exactly the defect under test.
          const rl = createInterface({ input: createReadStream(dest, { end: 1024 }), crlfDelay: Infinity });
          let first = '';
          for await (const l of rl) { first = l; break; }
          if (!first.includes('scratch.events')) {
            fail('the rename applied at size', `first line was ${JSON.stringify(first.slice(0, 80))}`);
          } else {
            ok(`a ${(plain.length / 1024 / 1024) | 0} MB dump round-trips and is renamed, past a ceiling that threw "${threw}"`);
          }
        }
      });
    }
  }
}

// The order inside restoreIntoSchema: the plaintext is written out BEFORE the
// target schema is dropped, so an artefact that cannot be opened does not cost
// the caller the schema they still have. Testable without a database, because
// the two orders fail with different errors: decrypt-first reports a cipher or
// gzip failure, drop-first cannot even reach that and reports a connection
// failure to a host that does not exist. Cheap, and it pins the one property in
// this change that a reader would otherwise have to take on trust.
{
  const keyHex = randomBytes(32).toString('hex');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const good = Buffer.concat([iv, c.update(gzipSync(Buffer.from('SELECT 1;\n'))), c.final(), c.getAuthTag()]);
  const corrupt = Buffer.from(good);
  corrupt[corrupt.length - 1] ^= 0xff; // break the GCM tag, so decrypt must fail

  const before = readdirSync(tmpdir()).filter((n) => n.startsWith('squareup-restore-')).length;
  let message = '';
  try {
    await restoreIntoSchema({
      dumpUrl: 'postgres://u:p@127.0.0.1:1/db?sslmode=disable',
      encrypted: corrupt, keyHex, schema: 'scratch_order_probe',
    });
    message = '(it did not throw at all)';
  } catch (e) { message = e.message; }
  const after = readdirSync(tmpdir()).filter((n) => n.startsWith('squareup-restore-')).length;

  if (/ECONNREFUSED|ENOTFOUND|connect|password|role/i.test(message)) {
    fail('a bad artefact fails before the target schema is touched',
      `it reached the database first: ${message}`);
  } else if (!/auth|unsupported|incorrect header|unable to authenticate|tag/i.test(message)) {
    fail('a bad artefact fails on the artefact', `unexpected error: ${message}`);
  } else {
    ok('a corrupt artefact fails before anything is dropped');
  }
  if (after > before) {
    fail('a failed decrypt leaves no temp dump behind', `${after - before} left in ${tmpdir()}`);
  } else {
    ok('the temp dir is removed when the decrypt fails');
  }
}

if (failures.length) {
  console.error('\nrestore-stream-check: FAILED\n');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('\nrestore-stream-check: OK');
