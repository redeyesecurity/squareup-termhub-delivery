import { Pool, type QueryResultRow } from 'pg';
// EXTENSION IS REQUIRED, not style. src/lib/db.ts is imported by
// scripts/claim-reaper.mjs, which Node runs directly, and Node ESM does not
// resolve an extensionless specifier. tsc does not catch it; the hourly cron
// does, in production, by dying at import time. The repo's own script-entry
// gate caught this before it shipped.
import { SUPABASE_ROOT_CA } from './supabase-ca.ts';

// Supabase's transaction pooler hands a different server connection per
// transaction, so a session-level `search_path` would not stick. Every query in
// this app therefore schema-qualifies its tables as `squareup.<table>`.
declare global {
  // eslint-disable-next-line no-var
  var __squareupPool: Pool | undefined;
}

/**
 * The pool's TLS setting. The hosted default is unchanged and strict: verify the
 * Supabase pooler against its pinned CA (a man in the middle otherwise reads
 * every query, #197). A self-hosted deployment (SQ-994) runs its own Postgres,
 * often a plain container with TLS off, which refuses that negotiation and could
 * never connect. So an EXPLICIT `sslmode` in the connection string opts out, the
 * same knob scripts/lib/restore-schema.mjs already reads for the migrator:
 * `sslmode=disable` turns SSL off, any other explicit mode encrypts without the
 * CA pin. No sslmode at all keeps the strict hosted behaviour, so production is
 * byte-for-byte what it was.
 */
export function resolvePoolSsl(connectionString: string): false | { ca?: string; rejectUnauthorized: boolean } {
  let mode: string | null = null;
  try { mode = new URL(connectionString).searchParams.get('sslmode'); } catch { mode = null; }
  if (mode === 'disable') return false;
  if (mode) return { rejectUnauthorized: false };
  return { ca: SUPABASE_ROOT_CA, rejectUnauthorized: true };
}

function makePool(): Pool {
  const connectionString = process.env.SQUAREUP_DATABASE_URL;
  if (!connectionString) throw new Error('SQUAREUP_DATABASE_URL is not set');
  // One connection per function instance, released after 3s idle. The pooler
  // caps CLIENT connections at 200 for the whole project, and a frozen
  // serverless instance keeps its sockets open without its idle timer
  // running; at max 4, sixty-odd preview and production instances hit the cap
  // and every new instance, probe and migration got EMAXCONN (#66). With
  // transaction pooling one client per instance is plenty.
  return new Pool({
    connectionString,
    // VERIFY the server, do not merely encrypt to it. This was
    // `{ rejectUnauthorized: false }`, which negotiates TLS and then accepts
    // whatever certificate it is handed, so an attacker in path could present
    // their own and read every query and row. Enforcing SSL on the Supabase
    // side (done 2026-09-08) closes the downgrade-to-cleartext hole and does
    // nothing about that one: encryption without authentication stops passive
    // capture, not an active man in the middle.
    //
    // The pooler's certificate does not chain to the public roots, so the CA
    // has to be supplied. Measured against production before this shipped:
    // with the CA and rejectUnauthorized true the connection succeeds; with
    // rejectUnauthorized true and NO ca it fails with "self-signed certificate
    // in certificate chain", which is what proves this is verifying rather
    // than passing silently.
    ssl: resolvePoolSsl(connectionString),
    max: Number(process.env.SQUAREUP_DB_POOL_MAX ?? 1),
    idleTimeoutMillis: 3_000,
    connectionTimeoutMillis: 12_000,
    statement_timeout: 20_000,
  });
}

export function pool(): Pool {
  if (!global.__squareupPool) global.__squareupPool = makePool();
  return global.__squareupPool;
}

export async function q<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<T[]> {
  const res = await pool().query<T>(text, params as never[]);
  return res.rows;
}

export async function q1<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<T | null> {
  const rows = await q<T>(text, params);
  return rows[0] ?? null;
}

/** Run a set of statements in one transaction on a single connection. */
export async function tx<T>(fn: (c: {
  q: <R extends QueryResultRow = QueryResultRow>(t: string, p?: unknown[]) => Promise<R[]>;
  q1: <R extends QueryResultRow = QueryResultRow>(t: string, p?: unknown[]) => Promise<R | null>;
}) => Promise<T>): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query('begin');
    const helper = {
      q: async <R extends QueryResultRow = QueryResultRow>(t: string, p: unknown[] = []) =>
        (await client.query<R>(t, p as never[])).rows,
      q1: async <R extends QueryResultRow = QueryResultRow>(t: string, p: unknown[] = []): Promise<R | null> =>
        (await client.query<R>(t, p as never[])).rows[0] ?? null,
    };
    const out = await fn(helper);
    await client.query('commit');
    return out;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
