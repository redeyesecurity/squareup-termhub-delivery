'use client';

import Link from 'next/link';
import { useState } from 'react';
import { timeAgo } from '@/components/ui';
import { toast } from '@/components/Toaster';

/**
 * The human face of the SQ-1001 approval primitive: pending consequential
 * actions on a case, approved or denied from here rather than by hand against
 * the API. Only a human who is not the requester sees the buttons; the server
 * enforces the same rule, this just does not offer what it would refuse.
 */

export interface ActionView {
  id: string;
  issue_key: string;
  action_kind: 'isolate_host' | 'block_account' | 'close_case' | 'run_playbook';
  status: 'pending' | 'approved' | 'denied' | 'expired';
  requester_handle: string;
  decider_handle: string | null;
  reason: string | null;
  params: Record<string, unknown>;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
  expires_at: string;
}

const KIND_LABEL: Record<ActionView['action_kind'], string> = {
  isolate_host: 'Isolate host',
  block_account: 'Block account',
  close_case: 'Close case',
  run_playbook: 'Run playbook',
};

// Status drives the tone: a pending action wants attention, a decided one records what happened.
const STATUS_TONE: Record<ActionView['status'], { ink: string; bg: string; label: string }> = {
  pending: { ink: 'var(--tone-warn-ink)', bg: 'var(--tone-warn)', label: 'Awaiting approval' },
  approved: { ink: 'var(--tone-good-ink)', bg: 'var(--tone-good)', label: 'Approved' },
  denied: { ink: 'var(--tone-bad-ink)', bg: 'var(--tone-bad)', label: 'Denied' },
  expired: { ink: 'var(--tone-muted)', bg: 'var(--tone-muted)', label: 'Expired' },
};

function targetOf(params: Record<string, unknown>): string | null {
  for (const k of ['target', 'host', 'hostname', 'account', 'user', 'playbook']) {
    const v = params?.[k];
    if (typeof v === 'string' && v) return v;
  }
  return null;
}

export function CaseActions({
  initial, me, showCase = false,
}: { issueKey?: string; initial: ActionView[]; me: { handle: string; kind: string }; showCase?: boolean }) {
  const [actions, setActions] = useState<ActionView[]>(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(id: string, verb: 'approve' | 'deny') {
    setBusy(`${id}:${verb}`);
    setError(null);
    try {
      const res = await fetch(`/api/v1/actions/${id}/${verb}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error?.message ?? `Could not ${verb} the action.`);
        return;
      }
      const updated = data.action as ActionView | undefined;
      setActions((prev) => prev.map((a) => (a.id === id ? { ...a, ...(updated ?? {}), status: verb === 'approve' ? 'approved' : 'denied', decider_handle: me.handle } : a)));
      toast(verb === 'approve' ? 'Action approved' : 'Action denied', verb === 'approve' ? 'good' : 'neutral');
    } catch {
      setError(`Could not ${verb} the action. Try again.`);
    } finally {
      setBusy(null);
    }
  }

  if (actions.length === 0) {
    return <p className="px-1 py-2 text-[12px] text-faint">No consequential actions requested on this case.</p>;
  }

  return (
    <div className="space-y-2.5">
      {error && (
        <p className="rounded-lg px-3 py-2 text-[12px]"
          style={{ color: 'rgb(var(--tone-bad-ink))', background: 'rgb(var(--tone-bad) / 0.12)' }}>{error}</p>
      )}
      {actions.map((a) => {
        const tone = STATUS_TONE[a.status];
        const target = targetOf(a.params);
        const canDecide = a.status === 'pending' && me.kind === 'human' && me.handle !== a.requester_handle;
        const isRequester = me.handle === a.requester_handle;
        return (
          <div key={a.id} className="glass rounded-xl p-3"
            style={a.status === 'pending' ? { boxShadow: `inset 3px 0 0 rgb(${'var(--tone-warn)'} / 0.9)` } : undefined}>
            <div className="flex items-center gap-2">
              {showCase && (
                <Link href={`/t/${a.issue_key}`} className="chip mono text-[10px] hover:underline"
                  style={{ background: 'rgb(var(--tone-claim) / 0.14)', borderColor: 'rgb(var(--tone-claim) / 0.4)', color: 'rgb(var(--tone-claim-ink))' }}>
                  {a.issue_key}
                </Link>
              )}
              <span className="display text-[13px]">{KIND_LABEL[a.action_kind]}</span>
              {target && <span className="chip mono text-[10.5px]">{target}</span>}
              <span className="ml-auto chip text-[10px]" style={{ color: `rgb(${tone.ink})`, background: `rgb(${tone.bg} / 0.14)` }}>
                {tone.label}
              </span>
            </div>
            <p className="mt-1 text-[11.5px] text-dim">
              Requested by <span className="mono">{a.requester_handle}</span> {timeAgo(a.created_at)}
              {a.decider_handle && a.status !== 'pending' && (
                <> {'·'} {a.status} by <span className="mono">{a.decider_handle}</span></>
              )}
            </p>
            {a.reason && <p className="mt-1.5 text-[12px] text-dim">{a.reason}</p>}

            {canDecide && (
              <div className="mt-2.5 flex gap-2">
                <button className="btn btn-primary btn-sm" disabled={busy !== null}
                  onClick={() => decide(a.id, 'approve')}>
                  {busy === `${a.id}:approve` ? 'Approving...' : 'Approve'}
                </button>
                <button className="btn btn-glass btn-sm" disabled={busy !== null}
                  onClick={() => decide(a.id, 'deny')}
                  style={{ color: 'rgb(var(--tone-bad-ink))' }}>
                  {busy === `${a.id}:deny` ? 'Denying...' : 'Deny'}
                </button>
              </div>
            )}
            {a.status === 'pending' && isRequester && (
              <p className="mt-2 text-[11px] text-faint">You requested this. A different human must approve or deny it.</p>
            )}
            {a.status === 'pending' && me.kind !== 'human' && (
              <p className="mt-2 text-[11px] text-faint">A human must approve or deny this.</p>
            )}
          </div>
        );
      })}
    </div>
  );
}
