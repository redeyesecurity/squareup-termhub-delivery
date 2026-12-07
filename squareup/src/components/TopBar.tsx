'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { CommandPalette, type PaletteProject } from './CommandPalette';
import { Icon } from './icons';

/**
 * The persistent top bar (UI v2). Every enterprise tool (Jira, ServiceNow,
 * Zendesk) keeps one: where you are, one control to jump anywhere, quick-add,
 * and what needs your attention. It complements the sidebar rather than
 * replacing it.
 */

const TITLES: Record<string, string> = {
  '': 'Dashboard', perspective: 'Perspective', board: 'Sprint board', sprint: 'Sprint',
  team: 'Team', 'my-work': 'My work', issues: 'All issues', search: 'Search',
  projects: 'Projects', epics: 'Epics', chat: 'Chat', people: 'People and agents',
  teams: 'Teams', actions: 'Approvals', new: 'New issue', settings: 'Settings',
  t: 'Issue', p: 'Project', 'api-docs': 'API docs',
};

function openPalette() { window.dispatchEvent(new CustomEvent('open-cmdk')); }

export function TopBar({ projects, pendingApprovals }: { projects: PaletteProject[]; pendingApprovals: number }) {
  const path = usePathname();
  const seg = path.split('/').filter(Boolean);
  const title = TITLES[seg[0] ?? ''] ?? (seg[0] ? seg[0][0].toUpperCase() + seg[0].slice(1) : 'Dashboard');
  const crumb = seg[1] && (seg[0] === 't' || seg[0] === 'p') ? seg[1].toUpperCase() : null;

  return (
    <>
      <header className="topbar">
        <div className="flex min-w-0 items-center gap-2 pl-14 lg:pl-0">
          <span className="display truncate text-[15px]">{title}</span>
          {crumb && <span className="mono text-[12px] text-faint">/ {crumb}</span>}
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          <button
            onClick={openPalette}
            className="hidden items-center gap-2 rounded-lg border hairline px-3 py-1.5 text-[12.5px] text-faint transition-colors hover:text-dim sm:flex"
            style={{ background: 'rgb(var(--shade) / var(--sunken-a))' }}
          >
            <Icon name="search" />
            <span>Search or jump to...</span>
            <span className="kbd ml-2">⌘K</span>
          </button>

          <button onClick={openPalette} className="iconbtn sm:hidden" aria-label="Search"><Icon name="search" /></button>

          <Link href="/new" className="btn btn-primary btn-sm hidden md:inline-flex" title="Create issue">
            <Icon name="plus" /> Create
          </Link>
          <Link href="/new" className="iconbtn md:hidden" aria-label="Create issue"><Icon name="plus" /></Link>

          <Link href="/actions" className="iconbtn" aria-label={`Approvals${pendingApprovals ? `, ${pendingApprovals} waiting` : ''}`} title="Approvals">
            <Icon name="bell" />
            {pendingApprovals > 0 && <span className="count-dot">{pendingApprovals > 99 ? '99+' : pendingApprovals}</span>}
          </Link>
        </div>
      </header>

      <CommandPalette projects={projects} />
    </>
  );
}
