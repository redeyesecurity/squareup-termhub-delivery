'use client';

/**
 * Inline failure message + retry for an editor whose save was refused at the
 * edge, errored on the server, or never reached either (SQ-883, #288). Same
 * tone treatment as the actionError banner on the ticket page itself, kept
 * beside the field it names rather than at the top of the page, since the
 * point is that the field's content is still right there above it.
 */
export function ActionFailureBanner({
  message, onRetry, pending = false,
}: { message: string; onRetry: () => void; pending?: boolean }) {
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-[12px]"
      style={{ color: 'rgb(var(--tone-bad-ink))', background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)' }}>
      <span>{message}</span>
      <button
        type="button"
        onClick={onRetry}
        disabled={pending}
        className="btn btn-ghost btn-sm shrink-0"
        style={{ color: 'rgb(var(--tone-bad-ink))' }}
      >
        {pending ? 'Retrying...' : 'Retry'}
      </button>
    </div>
  );
}
