'use client';

/**
 * Export this page (#180).
 *
 * PRINT, not a library. The repo ships no chart or canvas dependency on
 * purpose, and html2canvas would be ~200KB in the browser to reproduce a layout
 * the browser can already paginate. `window.print()` gives a real PDF through
 * the system dialog, with selectable text and links that survive, which a
 * rasterised PNG does not.
 *
 * The print stylesheet in globals.css does the actual work: it drops the
 * chrome, opens the collapsed detail, and forces the light palette so the page
 * is not printed as white ink on a dark ground.
 *
 * For a PNG, the same dialog on macOS and most Linux offers it, and a screenshot
 * of the printed preview is what people reach for anyway. If a first-class PNG
 * is wanted it wants a server route rendering with headless Chrome, which is a
 * real dependency and a real decision rather than a rider on this change.
 */
export function ExportPage() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="btn btn-glass no-print"
      title="Print, or save as PDF from the print dialog"
    >
      Export
    </button>
  );
}
