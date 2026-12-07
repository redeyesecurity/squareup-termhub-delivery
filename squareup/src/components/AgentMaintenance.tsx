'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Avatar, SegmentedControl, timeAgo } from './ui';
import { toast } from './Toaster';
import { maintenanceCandidates, pooledIdleCount } from '@/lib/pooled-identity';

/**
 * Deactivate idle or dead agents (SQ-982 UI polish). The agent roster
 * accumulates agents that were named for one task and never seen again, which
 * clutters this page, the chat rosters, and the team view. Deactivating one sets
 * actors.active = false through the existing PATCH, and everything that lists
 * agents already filters on active, so it drops out everywhere at once. It is
 * reversible (not a delete) and admin-only; the server enforces the same.
 *
 * Pooled worker identities never appear here (SQ-1220, #298): they are idle by
 * design between spawns, so every idle filter matched the whole pool and one
 * click deactivated all twenty. `maintenanceCandidates` drops them before the
 * list and before select-all, and the actors PATCH refuses them server-side.
 */

export interface MaintAgent { handle: string; display_name: string; title?: string | null; avatar_hue: number; last_seen_at: string | null }

const THRESHOLDS: Array<{ value: string; label: string; days: number | null }> = [
  { value: '7', label: 'Idle 7d+', days: 7 },
  { value: '30', label: 'Idle 30d+', days: 30 },
  { value: 'never', label: 'Never seen', days: null },
];

export function AgentMaintenance({ agents, isAdmin }: { agents: MaintAgent[]; isAdmin: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [threshold, setThreshold] = useState<string>('30');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const now = useMemo(() => Date.now(), []);
  const days = THRESHOLDS.find((t) => t.value === threshold)?.days ?? null;
  const idle = useMemo(() => maintenanceCandidates(agents, days, now), [agents, days, now]);
  const pooled = useMemo(() => pooledIdleCount(agents, days, now), [agents, days, now]);

  if (!isAdmin) return null;

  const allOn = sel.size > 0 && sel.size === idle.length;
  const toggle = (h: string) => setSel((p) => { const n = new Set(p); n.has(h) ? n.delete(h) : n.add(h); return n; });
  const toggleAll = () => setSel(allOn ? new Set() : new Set(idle.map((a) => a.handle)));

  async function deactivate() {
    if (sel.size === 0) return;
    setBusy(true); setNote(null);
    const handles = [...sel]; let ok = 0;
    for (const h of handles) {
      try {
        const res = await fetch(`/api/v1/actors/${h}`, {
          method: 'PATCH', credentials: 'include',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ active: false }),
        });
        if (res.ok) ok += 1;
      } catch { /* counted as a miss */ }
    }
    setBusy(false);
    setNote(`Deactivated ${ok}/${handles.length}${ok < handles.length ? ' (some refused)' : ''}. They drop from rosters and lists.`);
    toast(`Deactivated ${ok}/${handles.length} idle agent${handles.length === 1 ? '' : 's'}`, ok === handles.length ? 'good' : 'info');
    setSel(new Set());
    router.refresh();
  }

  return (
    <div className="glass sheen rounded-2xl">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <span className="eyebrow">Deactivate idle agents</span>
        <span className="badge badge-neutral">{idle.length} idle</span>
        <span className="ml-auto text-faint text-[12px]">{open ? 'hide' : 'manage'}</span>
      </button>
      {open && (
        <div className="border-t hairline p-3">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <SegmentedControl value={threshold} onChange={(v) => { setThreshold(v); setSel(new Set()); }} options={THRESHOLDS.map((t) => ({ value: t.value, label: t.label }))} />
            <span className="ml-auto text-[11px] text-faint">{idle.length} match{pooled > 0 ? `, ${pooled} pooled worker identit${pooled === 1 ? 'y' : 'ies'} held back` : ''}</span>
          </div>
          {note && <p className="mb-2 rounded-lg px-3 py-2 text-[12px]" style={{ color: 'rgb(var(--tone-good-ink))', background: 'rgb(var(--tone-good) / 0.12)' }}>{note}</p>}
          {idle.length === 0 ? (
            <p className="px-1 py-4 text-center text-[12px] text-faint">No agents match this threshold. The roster is clean.</p>
          ) : (
            <>
              <label className="mb-2 flex items-center gap-2 text-[12px] text-dim">
                <input type="checkbox" checked={allOn} ref={(el) => { if (el) el.indeterminate = sel.size > 0 && !allOn; }} onChange={toggleAll} />
                {sel.size > 0 ? `${sel.size} selected` : 'Select all'}
              </label>
              <div className="max-h-[280px] space-y-1 overflow-y-auto">
                {idle.map((a) => (
                  <label key={a.handle} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 row-hover">
                    <input type="checkbox" checked={sel.has(a.handle)} onChange={() => toggle(a.handle)} />
                    <Avatar handle={a.handle} name={a.display_name} kind="agent" hue={a.avatar_hue} size={20} />
                    <span className="mono min-w-0 flex-1 truncate text-[12px]">{a.handle}</span>
                    <span className="text-[10px] text-faint">{a.last_seen_at ? timeAgo(a.last_seen_at) : 'never seen'}</span>
                  </label>
                ))}
              </div>
              <div className="mt-3 flex items-center gap-2">
                <button className="btn btn-primary btn-sm" disabled={busy || sel.size === 0} onClick={deactivate}>
                  {busy ? 'Deactivating...' : `Deactivate ${sel.size || ''}`.trim()}
                </button>
                <span className="text-[11px] text-faint">Reversible: sets the agent inactive, does not delete it.</span>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
