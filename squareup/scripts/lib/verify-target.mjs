/**
 * Where the backup verify may restore: a loopback Postgres, and nothing else
 * (SQ-1608).
 *
 * The verify used to restore a full second copy of the `squareup` schema into
 * the LIVE database. Live schema 344 MB against a 500 MB disk cap shared by the
 * whole org: over the cap Postgres blocks every INSERT on extend and SquareUP
 * and the CRM go down (#189, #192, #308). The restore now goes to a throwaway
 * cluster that scripts/pg-scratch.sh starts on the runner, and THIS is the
 * property that keeps it there: the verify refuses any target that is not on
 * this machine. It does `drop schema squareup cascade` on whatever it is given,
 * so "was handed the production URL by a mistaken env var" has to be an error
 * before a connection is opened, not a thing noticed afterwards.
 *
 * Strict on purpose. libpq lets a query parameter override the URL's host
 * (`postgres://127.0.0.1/db?host=db.x.supabase.co`), and a comma list means
 * several hosts. Both are how a URL that LOOKS loopback connects elsewhere, so
 * the only query parameter allowed is `sslmode`.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * @param {string|undefined} raw the verify target URL
 * @returns {string|null} why it is refused, or null when it is loopback
 */
export function verifyTargetRefusal(raw) {
  if (!raw) return 'no verify target was given';
  let url;
  try { url = new URL(raw); } catch { return 'the verify target is not a URL'; }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return `the verify target scheme ${url.protocol} is not postgres:`;
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    return `the verify target host ${url.hostname || '(none)'} is not loopback (127.0.0.1, localhost, ::1): `
      + 'the verify drops and rewrites the squareup schema on its target and must never be pointed at a real database';
  }
  for (const key of url.searchParams.keys()) {
    if (key !== 'sslmode') {
      return `the verify target carries the query parameter ${key}, which libpq can use to connect somewhere other than the host shown`;
    }
  }
  return null;
}

/** Throws when the target is not loopback; returns the URL otherwise. */
export function assertVerifyTarget(raw) {
  const why = verifyTargetRefusal(raw);
  if (why) throw new Error(`verify REFUSED (SQ-1608): ${why}`);
  return raw;
}
