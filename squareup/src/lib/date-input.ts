// Pure, no imports (scripts/date-input-check.mjs runs this standalone, and a
// dependency here is a dependency the check would have to fake).
//
// `<input type="date">` accepts exactly `yyyy-MM-dd` (HTML living standard) and
// silently blanks itself, with a console warning, on anything else. node-postgres
// parses a `date` column into a JS `Date`, so a row read straight off `pg` and
// handed to `defaultValue`/`value` is a `Date`, not a string; React then falls
// back to `String(date)` to set the DOM property, which is `Date.prototype.toString()`
// ("Sat Sep 19 2026 00:00:00 GMT+0000 (Coordinated Universal Time)"), not an ISO
// date. That is SQ-884/#290: two "does not conform to the required format,
// yyyy-MM-dd" warnings per ticket page load and a due-date box that reads blank
// even though the issue has one.
//
// UTC is deliberate, not a shortcut: a `date` column has no time-of-day or zone
// to begin with, so reading it back through the LOCAL calendar can roll it a day
// either way depending on the server's TZ. Slicing the UTC fields is the one
// reading that is the same value everywhere this runs.
export function toDateInputValue(value: string | Date | null | undefined): string {
  if (value === null || value === undefined) return '';

  let d: Date;
  if (value instanceof Date) {
    d = value;
  } else {
    const s = value.trim();
    if (!s) return '';
    // A bare `yyyy-MM-dd` is already exactly what the input wants; pass it
    // through rather than round-tripping it through `Date`, which would parse
    // it as UTC midnight and then risk a local-zone shift on `toString()`
    // elsewhere in the caller. Anything else (a full ISO timestamp, or a
    // `Date#toString()` that reached here as a string) still goes through
    // `Date` below.
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    d = new Date(s);
  }

  if (Number.isNaN(d.getTime())) return '';

  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
