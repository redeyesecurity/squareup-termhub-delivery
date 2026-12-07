'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Avatar, PriorityDot, StatusPill, TypeGlyph, timeAgo } from './ui';
import { toast } from './Toaster';
import { PRIORITIES, ISSUE_TYPES, TYPE_META, type IssueType, type Priority, type StatusCategory } from '@/lib/types';

/**
 * The v2 enterprise issue table: selectable rows, a bulk-action bar, and a
 * density toggle, the controls Jira and ServiceNow put on a work list. Server
 * still filters, sorts and paginates (the page owns that); this adds the
 * client-side selection and bulk edit on top of the returned page. Bulk edits
 * go through the real PATCH /api/v1/issues/{key} one row at a time, then refresh.
 */

export interface TableRow {
  key: string;
  title: string;
  type: string;
  priority: string;
  status_name: string;
  status_category: string;
  status_color?: string | null;
  assignee_handle?: string | null;
  assignee_name?: string | null;
  assignee_kind?: string | null;
  assignee_hue?: number | null;
  claim_handle?: string | null;
  sprint_name?: string | null;
  project_key?: string | null;
  last_activity_at?: string | null;
  updated_at?: string | null;
}

export interface Assignee { handle: string; display_name: string; kind: string; avatar_hue: number }

const DENSITY_KEY = 'squareup-density';

export function IssueTableV2({
  issues, assignees, showProject = true,
}: { issues: TableRow[]; assignees: Assignee[]; showProject?: boolean }) {
  const router = useRouter();
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [density, setDensity] = useState<'comfortable' | 'compact'>('comfortable');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  // Read the saved density once on mount without an effect dependency dance.
  useMemo(() => {
    try { const d = localStorage.getItem(DENSITY_KEY); if (d === 'compact' || d === 'comfortable') setDensity(d); } catch { /* blocked */ }
  }, []);
  const setDens = (d: 'comfortable' | 'compact') => { setDensity(d); try { localStorage.setItem(DENSITY_KEY, d); } catch { /* blocked */ } };

  const allKeys = useMemo(() => issues.map((i) => i.key), [issues]);
  const allOn = sel.size > 0 && sel.size === issues.length;
  const toggle = (k: string) => setSel((p) => { const n = new Set(p); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const toggleAll = () => setSel(allOn ? new Set() : new Set(allKeys));

  async function bulk(patch: Record<string, unknown>, label: string) {
    if (sel.size === 0) return;
    setBusy(true); setNote(null);
    const keys = [...sel];
    let ok = 0;
    for (const key of keys) {
      try {
        const res = await fetch(`/api/v1/issues/${key}`, {
          method: 'PATCH', credentials: 'include',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
        });
        if (res.ok) ok += 1;
      } catch { /* counted as a miss below */ }
    }
    setBusy(false);
    setNote(`${label}: ${ok}/${keys.length} updated${ok < keys.length ? ' (some refused, likely permission)' : ''}`);
    toast(`${label}: ${ok}/${keys.length} updated`, ok === keys.length ? 'good' : 'info');
    setSel(new Set());
    router.refresh();
  }

  const pad = density === 'compact' ? '0.32rem 0.6rem' : '0.6rem 0.75rem';

  return (
    <div>
      {/* Toolbar: density + selection summary */}
      <div className="flex items-center gap-3 border-b hairline px-3 py-2">
        <label className="flex items-center gap-2 text-[12px] text-dim">
          <input type="checkbox" checked={allOn} ref={(el) => { if (el) el.indeterminate = sel.size > 0 && !allOn; }} onChange={toggleAll} />
          {sel.size > 0 ? `${sel.size} selected` : 'Select'}
        </label>
        <div className="ml-auto flex items-center gap-2">
          {note && <span className="text-[11px] text-faint">{note}</span>}
          <div className="seg">
            <button className="seg-btn" data-active={density === 'comfortable'} onClick={() => setDens('comfortable')}>Comfortable</button>
            <button className="seg-btn" data-active={density === 'compact'} onClick={() => setDens('compact')}>Compact</button>
          </div>
        </div>
      </div>

      {/* Bulk-action bar: appears only with a selection */}
      {sel.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b hairline px-3 py-2" style={{ background: 'rgb(var(--su-cyan) / 0.06)' }}>
          <span className="badge badge-info">{sel.size} selected</span>
          <select className="field !w-auto !py-1 text-[12px]" disabled={busy} defaultValue=""
            onChange={(e) => { if (e.target.value) { void bulk({ priority: e.target.value }, 'Priority'); e.target.value = ''; } }}>
            <option value="" disabled>Set priority...</option>
            {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
          <select className="field !w-auto !py-1 text-[12px]" disabled={busy} defaultValue=""
            onChange={(e) => { if (e.target.value) { void bulk({ type: e.target.value }, 'Type'); e.target.value = ''; } }}>
            <option value="" disabled>Set type...</option>
            {ISSUE_TYPES.map((t) => <option key={t} value={t}>{TYPE_META[t].label}</option>)}
          </select>
          <select className="field !w-auto !py-1 text-[12px]" disabled={busy} defaultValue=""
            onChange={(e) => { if (e.target.value) { void bulk({ assignee: e.target.value === '__none' ? null : e.target.value }, 'Assignee'); e.target.value = ''; } }}>
            <option value="" disabled>Assign to...</option>
            <option value="__none">Unassign</option>
            {assignees.map((a) => <option key={a.handle} value={a.handle}>{a.display_name} (@{a.handle})</option>)}
          </select>
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setSel(new Set())}>Clear</button>
          {busy && <span className="text-[11px] text-faint">Applying...</span>}
        </div>
      )}

      <div className="scroll-x">
        <table className="su-table">
          <thead>
            <tr>
              <th style={{ width: 34 }}></th>
              <th style={{ width: 30 }}></th>
              <th style={{ width: 92 }}>Key</th>
              <th>Summary</th>
              <th style={{ width: 84 }}>Priority</th>
              {showProject && <th style={{ width: 64 }}>Project</th>}
              <th style={{ width: 130 }}>Status</th>
              <th style={{ width: 150 }}>Assignee</th>
              <th style={{ width: 96 }}>Updated</th>
            </tr>
          </thead>
          <tbody>
            {issues.map((i) => {
              const done = i.status_category === 'done';
              const selected = sel.has(i.key);
              return (
                <tr key={i.key} data-selected={selected} className="cursor-pointer"
                  onClick={(e) => { if ((e.target as HTMLElement).closest('input,select,button,a')) return; router.push(`/t/${i.key}`); }}>
                  <td style={{ padding: pad }} onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" checked={selected} onChange={() => toggle(i.key)} />
                  </td>
                  <td style={{ padding: pad }}><TypeGlyph type={i.type as IssueType} /></td>
                  <td style={{ padding: pad }}><span className="mono text-[11.5px] text-dim">{i.key}</span></td>
                  <td style={{ padding: pad }}>
                    <span className={`line-clamp-1 text-[13px] ${done ? 'text-dim line-through decoration-current/30' : ''}`}>{i.title}</span>
                  </td>
                  <td style={{ padding: pad }}><PriorityDot priority={i.priority as Priority} withLabel /></td>
                  {showProject && <td style={{ padding: pad }}><span className="mono text-[10.5px] text-faint">{i.project_key ?? ''}</span></td>}
                  <td style={{ padding: pad }}><StatusPill name={i.status_name} category={i.status_category as StatusCategory} color={i.status_color ?? undefined} /></td>
                  <td style={{ padding: pad }}>
                    {i.assignee_handle ? (
                      <span className="flex items-center gap-1.5">
                        <Avatar handle={i.assignee_handle} name={i.assignee_name ?? undefined} kind={i.assignee_kind ?? undefined} hue={Number(i.assignee_hue ?? 205)} size={18} />
                        <span className="truncate text-[12px] text-dim">{i.assignee_name ?? i.assignee_handle}</span>
                      </span>
                    ) : <span className="text-[11px] text-faint">Unassigned</span>}
                  </td>
                  <td style={{ padding: pad }}><span className="text-[11px] text-faint">{timeAgo(i.last_activity_at ?? i.updated_at)}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {issues.length === 0 && <p className="px-4 py-10 text-center text-[13px] text-faint">Nothing matches. Widen the state to Everything, or clear the search.</p>}
      </div>
    </div>
  );
}
