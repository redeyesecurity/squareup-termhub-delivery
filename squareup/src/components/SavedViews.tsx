'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Saved views (UI v2): name the current filter set and come back to it, the way
 * Jira saves filters and ServiceNow saves lists. Stored in localStorage (per
 * browser) rather than the server: a view is a personal shortcut, and keeping it
 * client-side needs no schema and no migration. A view is just the issue query
 * string, so applying one is a plain navigation.
 */

interface View { name: string; query: string }
const KEY = 'squareup-saved-views';

function load(): View[] {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function save(views: View[]) { try { localStorage.setItem(KEY, JSON.stringify(views)); } catch { /* blocked */ } }

export function SavedViews({ currentQuery }: { currentQuery: string }) {
  const router = useRouter();
  const [views, setViews] = useState<View[]>([]);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');

  useEffect(() => setViews(load()), []);

  const apply = (q: string) => router.push(q ? `/issues?${q}` : '/issues');
  const add = () => {
    const n = name.trim();
    if (!n) return;
    const next = [...views.filter((v) => v.name !== n), { name: n, query: currentQuery }];
    setViews(next); save(next); setName(''); setAdding(false);
  };
  const remove = (n: string) => { const next = views.filter((v) => v.name !== n); setViews(next); save(next); };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="eyebrow w-[52px] shrink-0" style={{ fontSize: '0.625rem' }}>Views</span>
      {views.length === 0 && !adding && <span className="text-[11px] text-faint">Save a filter set to reuse it.</span>}
      {views.map((v) => (
        <span key={v.name} className="chip group" style={{ paddingRight: '0.25rem' }}>
          <button className="hover:accent" onClick={() => apply(v.query)} title="Apply view">{v.name}</button>
          <button className="ml-1 text-faint hover:text-[rgb(var(--tone-bad-ink))]" onClick={() => remove(v.name)} title="Delete view" aria-label={`Delete ${v.name}`}>x</button>
        </span>
      ))}
      {adding ? (
        <span className="flex items-center gap-1">
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') add(); if (e.key === 'Escape') { setAdding(false); setName(''); } }}
            placeholder="View name" className="field !w-[130px] !py-1 text-[12px]" />
          <button className="btn btn-primary btn-sm" onClick={add}>Save</button>
          <button className="btn btn-ghost btn-sm" onClick={() => { setAdding(false); setName(''); }}>Cancel</button>
        </span>
      ) : (
        <button className="btn btn-glass btn-sm" onClick={() => setAdding(true)}>+ Save current</button>
      )}
    </div>
  );
}
