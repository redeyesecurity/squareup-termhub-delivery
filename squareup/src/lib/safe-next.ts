/**
 * Where a sign-in or a form may send the browser next: a path on this site, or
 * the fallback (#395).
 *
 * `startsWith('/')` is not that test. `//evil.example` and `/\evil.example` both
 * pass it and resolve to another host, because URL parsers read the first as
 * scheme-relative and treat a backslash as a slash. So does a tab or newline
 * after the first slash, which the parser strips. Dot segments are the subtle
 * one: `/.//evil.example` parses as a same-site URL whose pathname is
 * `//evil.example`, so the value has to be checked again AFTER normalising, and
 * what comes back is the normalised form rather than the input.
 *
 * Import-free, so a check script and every call site share this one definition.
 */
const PROBE_ORIGIN = 'https://safe-next.invalid';
const MAX_LENGTH = 1024;

export function safeNext(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LENGTH) return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//')) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  let url: URL;
  try {
    url = new URL(raw, PROBE_ORIGIN);
  } catch {
    return fallback;
  }
  if (url.origin !== PROBE_ORIGIN) return fallback;
  const out = `${url.pathname}${url.search}${url.hash}`;
  return out.startsWith('//') ? fallback : out;
}
