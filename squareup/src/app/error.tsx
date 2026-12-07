'use client';

import Link from 'next/link';
import { useEffect } from 'react';

// Per-segment error boundary. Any page that throws while rendering lands here
// inside the normal chrome, instead of a raw white screen, so a live demo
// degrades gracefully and stays navigable.
export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Surface it so a failure during a demo can be diagnosed afterwards.
    console.error(error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-center">
      <p className="display text-5xl accent">Something broke</p>
      <p className="max-w-md text-[15px] text-dim">
        This view hit an error and stopped rendering. The rest of SquareUP is fine. Try again, or head back to the
        dashboard.
      </p>
      {error.digest ? <p className="mono text-xs text-faint">ref {error.digest}</p> : null}
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={reset} className="btn btn-primary">
          Try again
        </button>
        <Link href="/" className="btn btn-glass">
          Back to the dashboard
        </Link>
      </div>
    </div>
  );
}
