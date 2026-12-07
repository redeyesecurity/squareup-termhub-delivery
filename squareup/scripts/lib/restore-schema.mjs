/**
 * Restore an encrypted SquareUP dump into a NAMED schema on a database.
 *
 * Used three ways: the hourly backup restores into a throwaway LOCAL Postgres
 * to prove the artefact is good (SQ-1608; scripts/lib/verify-target.mjs refuses
 * anything that is not loopback), the weekly drill restores into a fresh
 * instance, and an operator restores into `squareup` (or beside it) when
 * something has gone wrong. Same code path every time, on purpose: the restore
 * that gets exercised every hour is the one you will reach for.
 *
 * The dump is plain SQL with every identifier qualified as `squareup.`, so a
 * schema rename is a textual substitution, done line by line and NEVER inside a
 * COPY data block, where a message body could legitimately contain the string.
 */
import { spawnSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';
import pg from 'pg';
import { labelConnection } from './pool-saturation.mjs';
import { withTempDir } from './tmpdir.mjs';

/**
 * How to connect, for the pg driver and for psql, from one connection string.
 *
 * Production is a managed Postgres that requires TLS, so `sslmode=require` and
 * `rejectUnauthorized: false` were written straight into both call sites. The
 * fresh-instance drill restores into a throwaway container with no TLS at all,
 * where forcing SSL fails before anything is proved. An explicit `sslmode` in
 * the URL now wins; absent one, the old behaviour is unchanged.
 */
export function connectionFor(dumpUrl) {
  const url = new URL(dumpUrl);
  const mode = url.searchParams.get('sslmode');
  const off = mode === 'disable';
  if (!mode) url.searchParams.set('sslmode', 'require');
  return {
    clientConfig: { connectionString: dumpUrl, ...(off ? {} : { ssl: { rejectUnauthorized: false } }) },
    psqlConn: url.toString(),
  };
}

/**
 * Open a client, retrying a POOLER failure (#254, #192).
 *
 * NO CALLER TODAY (SQ-1608). It served the hourly verify's connections to the
 * live database through the pooler, which are gone: the verify restores into a
 * local Postgres that has no pooler to blip. It is kept, with its classifier
 * (`isPoolerBlip`, pinned by backup-retry-check), as the one tested way to open
 * an owner connection through Supavisor with a bounded retry.
 *
 * WHAT IT RETRIES. Supavisor answers `(EAUTHQUERY) auth_query secret check
 * timed out` when it cannot resolve its auth query. It is not a credential
 * problem: on 2026-09-19 the same credentials dumped 177 MB a minute earlier and
 * the next hourly run was clean, and the previous occurrence (CHANGELOG 0.45.2)
 * recorded a direct probe succeeding three times out of three at rest. A wrong
 * password does NOT look like this, and is not retried: it fails the same way
 * three times and the run reports it, which is what should happen.
 *
 * THREE ATTEMPTS, not more. The point is to ride out a blip, not to sit on a
 * dead pooler for the rest of the hour: the next hourly run is a better retry
 * than a fourth attempt here. Every attempt is logged, so a run that needed one
 * is visibly different from a run that did not, and a pooler degrading over days
 * shows up as retries rather than as silence.
 */
export async function connectRetrying(dumpUrl, { attempts = 3, sleepMs = 3000, log = () => {}, what = 'verify', label } = {}) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    const db = new pg.Client(connectionFor(dumpUrl).clientConfig);
    try {
      await db.connect();
      if (label) await labelConnection(db, label);
      if (i > 1) log(`${what}: connected on attempt ${i} of ${attempts}`);
      return db;
    } catch (err) {
      last = err;
      await db.end().catch(() => {});
      if (!isPoolerBlip(err) || i === attempts) break;
      log(`${what}: pooler refused the connection (${String(err.message ?? err).slice(0, 80)}), attempt ${i} of ${attempts}, retrying in ${sleepMs / 1000}s`);
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }
  throw last;
}

/**
 * A pooler failure that is worth another go, as opposed to a refusal that will
 * say the same thing every time.
 *
 * Matched on the code AND the text: XX000 is Postgres's "internal error" catch
 * all and Supavisor reuses it for its own conditions, so the code alone would
 * retry things that are not this, and the text alone would retry a query result
 * that happened to contain the words.
 */
export function isPoolerBlip(err) {
  const text = String(err?.message ?? '');
  return err?.code === 'XX000' && /EAUTHQUERY|auth_query|Max client connections reached/i.test(text);
}

/**
 * The substitution, for ONE line, with the COPY-block state it needs.
 *
 * Extracted so the string driver and the stream driver cannot drift: the whole
 * risk in rewriting this as a stream is that the streaming version silently
 * disagrees with the one that has been restoring backups all year, and two
 * copies of a state machine is how that happens. There is one copy, and
 * `restore-stream-check.mjs` asserts the two drivers produce identical bytes.
 *
 * The state is why this returns a closure rather than a pure function: `inCopy`
 * has to persist across lines, and a COPY data block is passed through
 * untouched because a message body can legitimately contain `squareup.`.
 */
function schemaLineRewriter(from, to) {
  const qualified = new RegExp(`\\b${from}\\.`, 'g');
  const schemaKeyword = new RegExp(`\\bSCHEMA ${from}\\b`, 'g');
  const searchPath = new RegExp(`search_path = ${from}\\b`, 'g');
  let inCopy = false;
  return (line) => {
    if (inCopy) {
      if (line === '\\.') inCopy = false;
      return line;
    }
    const l = line
      .replace(qualified, `${to}.`)
      .replace(schemaKeyword, `SCHEMA ${to}`)
      .replace(searchPath, `search_path = ${to}`);
    if (/^COPY /.test(l)) inCopy = true;
    return l;
  };
}

/**
 * The string driver. NOT used by the restore path any more, and kept on purpose:
 * it is the reference the streaming driver is checked against, it is readable in
 * a way a Transform is not, and it is the shape every future reader will reach
 * for first. It carries the ceiling that started #185, so it must never be given
 * a whole dump again: at 512 MB `split('\n')` is a second copy of a string that
 * cannot exist. Fixture-sized inputs only.
 */
export function renameSchema(sql, from, to) {
  const rewrite = schemaLineRewriter(from, to);
  return sql.split('\n').map((line) => rewrite(line)).join('\n');
}

/**
 * The stream driver: the same rewrite, line by line, over a byte stream.
 *
 * Equivalent to `renameSchema` by construction, because both call
 * `schemaLineRewriter`. What this adds is the chunk arithmetic, and the two
 * places it can go wrong are both handled here rather than left to luck:
 *
 * - A line can straddle a chunk boundary, so the tail after the last newline is
 *   carried into the next chunk and only rewritten once it is whole. Rewriting a
 *   half line would let `squareup.` split across chunks pass through unchanged,
 *   which is a restore into the WRONG schema and no error anywhere.
 * - A UTF-8 code point can straddle a chunk boundary too, so decoding is done by
 *   StringDecoder rather than `chunk.toString()`, which would emit a replacement
 *   character and corrupt the dump. The dump carries message bodies, so
 *   multi-byte input is ordinary here, not exotic.
 *
 * The framing matches `split('\n').join('\n')` exactly: every element but the
 * last is emitted with its newline, and the last is emitted at flush without
 * one. So a dump that ends without a trailing newline still round-trips.
 */
export function renameSchemaStream(from, to) {
  const rewrite = schemaLineRewriter(from, to);
  const decoder = new StringDecoder('utf8');
  let carry = '';
  return new Transform({
    transform(chunk, _enc, cb) {
      const parts = (carry + decoder.write(chunk)).split('\n');
      carry = parts.pop();
      cb(null, parts.length ? parts.map((line) => rewrite(line) + '\n').join('') : '');
    },
    flush(cb) {
      cb(null, rewrite(carry + decoder.end()));
    },
  });
}

/**
 * Decrypt, gunzip and (optionally) rename an artefact STRAIGHT TO A FILE.
 *
 * This is #185. The old path built the gunzipped dump as one JS string, and once
 * the dump crossed Node's 512 MB string ceiling (`0x1fffffe8`) every call threw
 * before it reached psql. That was not only the hourly verify: `restore.mjs` and
 * `restore-drill.mjs` call the same function, so the artefacts in the bucket
 * could not be opened by the tooling that exists to open them. 25 consecutive
 * runs, and the failure was in the one path nobody exercises until they need it.
 *
 * The string was pure loss even before the ceiling: every consumer immediately
 * writes the text to a temp file for `psql -f`. Nothing ever wanted a string.
 * Nothing here holds more than one chunk of plaintext at a time now, so the
 * ceiling is not raised, it is gone: the limit is disk, and the encrypted
 * artefact (tens of MB) is the only thing still resident in memory.
 *
 * The GCM tag is set before any body byte is written, so an artefact that has
 * been tampered with fails at `final()` and rejects the pipeline, exactly as the
 * synchronous version failed. A partial file can be left behind on that failure,
 * which is why the caller writes into a temp dir it removes in a `finally` and
 * drops nothing until this has resolved.
 */
export async function writeDecryptedDump({ encrypted, keyHex, destPath, rename }) {
  const iv = encrypted.subarray(0, 12);
  const tag = encrypted.subarray(encrypted.length - 16);
  const body = encrypted.subarray(12, encrypted.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  decipher.setAuthTag(tag);
  const stages = [Readable.from([body]), decipher, createGunzip()];
  if (rename) stages.push(renameSchemaStream(rename.from, rename.to));
  stages.push(createWriteStream(destPath));
  await pipeline(...stages);
}

/**
 * A content digest per table: { table: md5-of-every-row }.
 *
 * Row counts are the wrong instrument for the question "did the data survive".
 * They are blind to value-level loss, and the value most at risk is the one the
 * counts cannot see: attachments.data is bytea, and a restore that brought back
 * every attachment row with an empty body would have matched on every count.
 * Hashing the rendered rows asks a different question, and it costs nothing at
 * this size.
 *
 * Determinism comes from ordering by the row hash rather than by any column, and
 * from pinning the three session settings that change how a row renders as text.
 * Both sides must therefore be digested through this function and no other.
 *
 * @param {import('pg').Client} client already connected; if it is inside a
 *   transaction the digest describes that snapshot
 */
export async function tableDigests(client, schema) {
  // Plain SET, not SET LOCAL. Outside a transaction SET LOCAL does not fail, it
  // warns and does nothing, so the digest would quietly be taken under whatever
  // the server default happened to be: the drift this is meant to pin. SET
  // applies either way and rolls back with the transaction if there is one.
  await client.query("set timezone to 'UTC'");
  await client.query("set bytea_output to 'hex'");
  await client.query('set extra_float_digits to 3');

  const { rows } = await client.query(
    'select tablename from pg_tables where schemaname = $1 order by tablename', [schema]);
  const digests = {};
  for (const { tablename } of rows) {
    const { rows: [{ d }] } = await client.query(
      `select coalesce(md5(string_agg(h, '' order by h)), 'empty') as d
         from (select md5(t.*::text) as h from ${schema}.${tablename} t) s`);
    digests[tablename] = d;
  }
  return digests;
}

/**
 * Returns { table: rowCount } for every table restored.
 *
 * The restore runs through psql, not the pg driver: a plain dump moves its data
 * with COPY ... FROM stdin, which only psql can execute. --single-transaction
 * means a half-restored schema is never left behind, and ON_ERROR_STOP means
 * the first error is the last, rather than a cascade that hides the cause.
 */
export async function restoreIntoSchema({ dumpUrl, encrypted, keyHex, schema }) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`bad schema name ${schema}`);
  const { clientConfig, psqlConn } = connectionFor(dumpUrl);

  // The dump is written out BEFORE the target schema is dropped, and that order
  // is load-bearing rather than incidental. An artefact that cannot be opened, a
  // wrong key, a truncated object, a failed GCM tag, must not cost the caller the
  // schema they still have: the old code decrypted first for the same reason,
  // and streaming to a file would have quietly reversed it if the write moved
  // below the drop. A failure here leaves the target exactly as it was.
  // withTempDir removes the dir in its own finally regardless of which stage
  // throws, so the half-written plaintext of a failed decrypt does not outlive
  // the call in the system temp dir (#292; previously a bare mkdtempSync whose
  // cleanup a failure path here could skip).
  await withTempDir('squareup-restore-', async (dir) => {
    const file = join(dir, `${schema}.sql`);
    await writeDecryptedDump({
      encrypted, keyHex, destPath: file,
      rename: schema === 'squareup' ? null : { from: 'squareup', to: schema },
    });

    const db = new pg.Client(clientConfig);
    await db.connect();
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();

    const r = spawnSync('psql', ['--single-transaction', '-v', 'ON_ERROR_STOP=1', '-q', '-f', file, psqlConn],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.status !== 0) throw new Error(`psql restore failed: ${r.stderr?.toString().slice(0, 600)}`);
  });

  const db2 = new pg.Client(clientConfig);
  await db2.connect();
  try {
    const { rows } = await db2.query(
      `select tablename from pg_tables where schemaname = $1 order by tablename`, [schema]);
    const counts = {};
    for (const { tablename } of rows) {
      const { rows: [{ n }] } = await db2.query(`select count(*)::bigint as n from ${schema}.${tablename}`);
      counts[tablename] = Number(n);
    }
    return counts;
  } finally {
    await db2.end();
  }
}
