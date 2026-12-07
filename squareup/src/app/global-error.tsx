'use client';

// Root boundary for a failure in the layout itself, where the app shell and its
// stylesheet may not have rendered. Styles are inlined so this page holds up on
// its own, with no dependency on globals.css having loaded.
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#f5f6f8',
          color: '#0f1720',
          fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
        }}
      >
        <div style={{ textAlign: 'center', padding: '2rem', maxWidth: 460 }}>
          <p style={{ fontSize: '2.5rem', fontWeight: 700, color: '#0e63c6', margin: '0 0 0.5rem' }}>
            SquareUP hit a snag
          </p>
          <p style={{ fontSize: '0.95rem', color: '#5b6675', margin: '0 0 1.25rem', lineHeight: 1.5 }}>
            The app failed to load this page. Reloading usually clears it.
          </p>
          {error.digest ? (
            <p style={{ fontFamily: 'ui-monospace, monospace', fontSize: '0.75rem', color: '#8a94a3', margin: '0 0 1.25rem' }}>
              ref {error.digest}
            </p>
          ) : null}
          <button
            type="button"
            onClick={reset}
            style={{
              cursor: 'pointer',
              border: '1px solid #0e63c6',
              background: '#0e63c6',
              color: '#fff',
              padding: '0.55rem 1rem',
              borderRadius: '0.55rem',
              fontSize: '0.9rem',
              fontWeight: 600,
            }}
          >
            Reload
          </button>
        </div>
      </body>
    </html>
  );
}
