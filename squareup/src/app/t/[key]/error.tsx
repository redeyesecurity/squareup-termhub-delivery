'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

/**
 * Route-level error boundary for the ticket page (SQ-883, #288).
 *
 * Every editor on this page now classifies and shows its own save failure
 * inline instead of throwing (title, description, comment composer, Move),
 * so a save refused at the edge no longer lands here. Reaching this boundary
 * means something else broke: a data load, a render bug, anything not
 * already caught closer to its source. Scoped to /t/[key] rather than
 * relying on the root boundary alone so the recovery link can say "back to
 * this ticket" instead of "back to the dashboard", which matters when the
 * failure was transient and a plain reload clears it.
 *
 * A native <a>, not next/link's <Link>: the target is the SAME dynamic route
 * that just failed to render, and Link's client-side navigation can resolve
 * against router state the errored tree left in a bad spot. A hard reload
 * re-fetches from the server with nothing carried over.
 */
export default function IssueError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const pathname = usePathname();

  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-center">
      <p className="display text-5xl accent">Something broke</p>
      <p className="max-w-md text-[15px] text-dim">
        This ticket hit an error and stopped rendering. Nothing else on SquareUP is affected. Try again, or go back
        to the ticket.
      </p>
      {error.digest ? <p className="mono text-xs text-faint">ref {error.digest}</p> : null}
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={reset} className="btn btn-primary">
          Try again
        </button>
        <a href={pathname} className="btn btn-glass">
          Back to ticket
        </a>
      </div>
    </div>
  );
}
