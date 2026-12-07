'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { timeAgo } from '@/components/ui';
import { toast } from '@/components/Toaster';

/**
 * The Dispatch button (#443). Rendered only when the server switch is on and
 * the viewer is a person who may dispatch; the route enforces both again.
 * Picks an agent, POSTs, and shows the ticket's dispatch state, which the
 * server derives from the newest dispatch event: the page refreshes as the
 * completion lands, so dispatched turns into responded or failed on its own.
 */

export interface DispatchStatusView {
  state: 'dispatched' | 'responded' | 'failed';
  agent: string | null;
  reason: string | null;
  at: string;
}

const TONE: Record<DispatchStatusView['state'], { ink: string; bg: string; label: string }> = {
  dispatched: { ink: 'var(--tone-warn-ink)', bg: 'var(--tone-warn)', label: 'Dispatched, waiting' },
  responded: { ink: 'var(--tone-good-ink)', bg: 'var(--tone-good)', label: 'Responded' },
  failed: { ink: 'var(--tone-bad-ink)', bg: 'var(--tone-bad)', label: 'Failed' },
};

export function DispatchPanel({
  issueKey, agents, status,
}: { issueKey: string; agents: Array<{ handle: string; display_name: string }>; status: DispatchStatusView | null }) {
  const router = useRouter();
  const [agent, setAgent] = useState(agents[0]?.handle ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function dispatch() {
    if (!agent) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/issues/${encodeURIComponent(issueKey)}/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ agent }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error?.message ?? 'Could not dispatch the ticket.');
        return;
      }
      toast(`${issueKey} dispatched to @${agent}`, 'good');
      router.refresh();
    } catch {
      setError('Could not dispatch the ticket. Try again.');
    } finally {
      setBusy(false);
    }
  }

  const tone = status ? TONE[status.state] : null;
  return (
    <div className="space-y-2">
      {status && tone && (
        <p className="flex items-center gap-2 text-[12px] text-dim">
          <span className="chip text-[10px]" style={{ color: `rgb(${tone.ink})`, background: `rgb(${tone.bg} / 0.14)` }}>
            {tone.label}
          </span>
          {status.agent && <span className="mono">@{status.agent}</span>}
          <span className="text-faint">{timeAgo(status.at)}</span>
        </p>
      )}
      {status?.state === 'failed' && status.reason && (
        <p className="text-[11px] text-faint">Reason: <span className="mono">{status.reason}</span></p>
      )}
      {error && (
        <p className="rounded-lg px-3 py-2 text-[12px]"
          style={{ color: 'rgb(var(--tone-bad-ink))', background: 'rgb(var(--tone-bad) / 0.12)' }}>{error}</p>
      )}
      {agents.length === 0 ? (
        <p className="text-[12px] text-faint">No active agent actors to dispatch to.</p>
      ) : (
        <>
          <select className="field text-[12px]" value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agent">
            {agents.map((a) => (
              <option key={a.handle} value={a.handle}>@{a.handle}{a.display_name && a.display_name !== a.handle ? ` (${a.display_name})` : ''}</option>
            ))}
          </select>
          <button type="button" className="btn btn-primary btn-sm w-full" disabled={busy || !agent} onClick={dispatch}>
            {busy ? 'Dispatching...' : `Dispatch ${issueKey}`}
          </button>
          <p className="text-[11px] text-faint">
            Claims it for the agent, posts @fleet in the project room, and asks the configured endpoint. The answer lands here as the agent&apos;s comment.
          </p>
        </>
      )}
    </div>
  );
}
