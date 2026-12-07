'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Command palette (UI v2): Cmd-K to jump anywhere or run an action, the way
 * Linear, Jira and ServiceNow all put one control in front of the whole app.
 * Opens on Cmd/Ctrl-K or a dispatched `open-cmdk` event (the top bar's search
 * button fires it). Fully keyboard driven: type to filter, arrows to move,
 * Enter to run, Escape to close.
 */

export interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  group: string;
  keywords?: string;
  run: (router: ReturnType<typeof useRouter>) => void;
}

export interface PaletteProject { key: string; name: string }

function setTheme(next: 'light' | 'dark') {
  try { localStorage.setItem('squareup-theme', next); } catch { /* blocked storage */ }
  document.documentElement.setAttribute('data-theme', next);
}

export function CommandPalette({ projects }: { projects: PaletteProject[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const items = useMemo<PaletteItem[]>(() => {
    const nav: Array<[string, string, string]> = [
      ['/', 'Dashboard', 'home overview'],
      ['/perspective', 'Perspective', 'analytics'],
      ['/board', 'Sprint board', 'kanban'],
      ['/sprint', 'Sprint', 'current'],
      ['/issues', 'All issues', 'list tickets'],
      ['/my-work', 'My work', 'assigned mine'],
      ['/actions', 'Approvals', 'soc consequential approve'],
      ['/team', 'Team', 'people fleet'],
      ['/epics', 'Epics', 'initiatives'],
      ['/chat', 'Chat', 'rooms messages'],
      ['/people', 'People and agents', 'roster'],
      ['/projects', 'Projects', 'all projects'],
      ['/settings/api-keys', 'API keys', 'tokens machine'],
      ['/api-docs', 'API docs', 'openapi reference'],
    ];
    const go = (href: string): PaletteItem['run'] => (r) => r.push(href);
    const list: PaletteItem[] = [
      { id: 'act:new', label: 'New issue', hint: 'Create', group: 'Actions', keywords: 'add create ticket', run: go('/new') },
      { id: 'act:approvals', label: 'Go to Approvals', hint: 'SOC', group: 'Actions', keywords: 'consequential', run: go('/actions') },
      { id: 'act:light', label: 'Switch to light theme', group: 'Actions', keywords: 'bright theme', run: () => setTheme('light') },
      { id: 'act:dark', label: 'Switch to dark theme', group: 'Actions', keywords: 'theme', run: () => setTheme('dark') },
    ];
    for (const [href, label, kw] of nav) list.push({ id: `nav:${href}`, label, group: 'Jump to', keywords: kw, run: go(href) });
    for (const p of projects) list.push({ id: `prj:${p.key}`, label: p.name, hint: p.key, group: 'Projects', keywords: p.key, run: go(`/p/${p.key}`) });
    return list;
  }, [projects]);

  const filtered = useMemo(() => {
    const qs = query.trim().toLowerCase();
    // A bare "SQ-14" style token jumps straight to that ticket.
    const key = query.trim().match(/^([a-z][a-z0-9]{1,9}-\d+)$/i);
    const base = qs
      ? items.filter((it) => `${it.label} ${it.hint ?? ''} ${it.keywords ?? ''}`.toLowerCase().includes(qs))
      : items;
    if (key) {
      return [{ id: 'open-key', label: `Open ${key[1].toUpperCase()}`, hint: 'Ticket', group: 'Jump to', run: (r: ReturnType<typeof useRouter>) => r.push(`/t/${key[1].toUpperCase()}`) } as PaletteItem, ...base];
    }
    return base;
  }, [items, query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((v) => !v); }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('open-cmdk', onOpen as EventListener);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('open-cmdk', onOpen as EventListener); };
  }, []);

  useEffect(() => {
    if (open) { setQuery(''); setActive(0); setTimeout(() => inputRef.current?.focus(), 0); }
  }, [open]);
  useEffect(() => setActive(0), [query]);

  if (!open) return null;

  const run = (it: PaletteItem) => { setOpen(false); it.run(router); };

  let idx = -1;
  const groups = [...new Set(filtered.map((f) => f.group))];

  return (
    <div className="cmdk-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
      <div className="cmdk-panel" role="dialog" aria-modal="true">
        <input
          ref={inputRef}
          className="cmdk-input"
          placeholder="Search or jump to... (try a ticket key like PROJ-12)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, filtered.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (e.key === 'Enter') { e.preventDefault(); if (filtered[active]) run(filtered[active]); }
            else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
          }}
        />
        <div className="cmdk-list">
          {filtered.length === 0 && <p className="px-3 py-6 text-center text-[13px] text-faint">No matches.</p>}
          {groups.map((g) => (
            <div key={g}>
              <p className="cmdk-group">{g}</p>
              {filtered.filter((f) => f.group === g).map((it) => {
                idx += 1;
                const i = idx;
                return (
                  <button
                    key={it.id}
                    className="cmdk-item"
                    data-active={i === active}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => run(it)}
                  >
                    <span className="flex-1 truncate">{it.label}</span>
                    {it.hint && <span className="mono text-[10.5px] text-faint">{it.hint}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-3 border-t hairline px-3 py-2 text-[10.5px] text-faint">
          <span><span className="kbd">up</span> <span className="kbd">down</span> to move</span>
          <span><span className="kbd">enter</span> to run</span>
          <span><span className="kbd">esc</span> to close</span>
        </div>
      </div>
    </div>
  );
}
