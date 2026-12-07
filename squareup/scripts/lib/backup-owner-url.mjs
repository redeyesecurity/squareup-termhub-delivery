/**
 * The backup owner connection must not ride the transaction-mode pooler
 * (redeye_squareup#309, SQ-1419).
 *
 * Incident 2026-09-24 20:42Z to 21:00Z: the hourly verify restored the schema
 * into a scratch schema over SQUAREUP_MIGRATION_URL, which pointed at Supavisor
 * transaction mode (port 6543), the SAME pool the live app uses. The restore held
 * checkouts, the pool (max_connections 60) emptied, and SquareUP and the CRM were
 * down for 18 minutes; the checkout timeouts outlasted the cancelled job by seven
 * minutes. pg_dump and pg_restore want a session: prepared statements, SET, and
 * long-held connections, none of which belong in a pool sized for the app's
 * short transactions. Supabase serves session mode on the same pooler host at
 * port 5432, and the CRM's nightly full backup already dumps through it.
 *
 * Pure, no imports, so the check script and the backup can both read it.
 */
export const TRANSACTION_POOL_PORT = 6543;

/**
 * Returns the reason the URL is unsafe for the owner connection, or null when it
 * is fine. Only a Supabase pooler host on 6543 is refused: a local Postgres or a
 * direct db.<ref>.supabase.co connection has no transaction pool to exhaust.
 */
export function ownerUrlRefusal(connectionString) {
  let u;
  try {
    u = new URL(connectionString);
  } catch {
    return 'is not a URL';
  }
  const host = u.hostname.toLowerCase();
  const port = Number(u.port || 5432);
  if (host.endsWith('.pooler.supabase.com') && port === TRANSACTION_POOL_PORT) {
    return `points at the Supavisor TRANSACTION pool (${host}:${port}), the pool the live app runs on. ` +
      'A dump or restore holding checkouts there emptied it on 2026-09-24 and took SquareUP and the CRM down (#309). ' +
      'Use session mode on the same host, port 5432.';
  }
  return null;
}
