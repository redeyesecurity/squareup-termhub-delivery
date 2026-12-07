'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Avatar } from './ui';
import { Icon } from './icons';
import { ThemeToggle } from './ThemeToggle';

export interface NavProject { key: string; name: string; hue: number; open_issues?: number }

// Sprint, All issues and Search are top-level entries because each answers a
// question asked from anywhere. Reaching the running sprint used to mean picking
// a project first and opening its Sprints tab, there was no list of everything
// at all, and search was only the box above, which is unreachable by anyone not
// looking for it.
const MAIN = [
  { href: '/', label: 'Dashboard', icon: 'dashboard' },
  { href: '/perspective', label: 'Perspective', icon: 'perspective' },
  { href: '/board', label: 'Sprint board', icon: 'board' },
  { href: '/sprint', label: 'Sprint', icon: 'sprint' },
  { href: '/team', label: 'Team', icon: 'team' },
  { href: '/actions', label: 'Approvals', icon: 'approvals' },
  { href: '/my-work', label: 'My work', icon: 'mywork' },
  { href: '/issues', label: 'All issues', icon: 'issues' },
  { href: '/search', label: 'Search', icon: 'search' },
  { href: '/projects', label: 'Projects', icon: 'projects' },
  { href: '/epics', label: 'Epics', icon: 'epics' },
  { href: '/chat', label: 'Chat', icon: 'chat' },
  { href: '/people', label: 'People & agents', icon: 'people' },
  { href: '/teams', label: 'Teams', icon: 'teams' },
];

const FOOT = [
  { href: '/settings/api-keys', label: 'API keys', icon: 'keys' },
  { href: '/api-docs', label: 'API docs', icon: 'docs' },
];

const ADMIN = [
  { href: '/settings/users', label: 'Users', icon: 'users' },
  { href: '/settings/retention', label: 'Retention & hold', icon: 'retention' },
  { href: '/settings/exports', label: 'Exports', icon: 'exports' },
];

export function Nav({
  projects, actor,
}: {
  projects: NavProject[];
  actor: { handle: string; display_name: string; kind: string; avatar_hue: number; is_admin: boolean };
}) {
  const path = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => setOpen(false), [path]);

  // Drive the push-drawer from a root class so the CSS can slide <main> (which
  // lives outside this component) as one piece. No overlay, no transparency.
  useEffect(() => {
    document.documentElement.classList.toggle('nav-open', open);
    return () => document.documentElement.classList.remove('nav-open');
  }, [open]);

  const active = (href: string) => (href === '/' ? path === '/' : path.startsWith(href));

  return (
    <>
      <button
        aria-label="Menu"
        onClick={() => setOpen((v) => !v)}
        className="su-hamburger btn btn-glass fixed left-3 top-3 z-50 h-9 w-9 !p-0 lg:hidden"
      >
        {open ? '✕' : '☰'}
      </button>

      <aside
        className="glass-rail su-sidebar fixed inset-y-0 left-0 z-40 flex w-[248px] flex-col border-r"
      >
        <div className="flex items-center gap-2.5 px-4 pb-4 pt-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/mark-128.png" alt="" width={30} height={30} className="rounded-lg" />
          <Link href="/" className="display text-[17px] tracking-tight">
            Square<span className="accent">UP</span>
          </Link>
        </div>

        <form
          action="/search"
          className="px-3 pb-3"
          onSubmit={(e) => {
            e.preventDefault();
            const v = searchRef.current?.value.trim();
            if (v) router.push(`/search?q=${encodeURIComponent(v)}`);
          }}
        >
          <div className="relative">
            <input ref={searchRef} name="q" placeholder="Search or jump to PROJ-12" className="field !py-1.5 !pl-8 text-[13px]" />
            <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint text-xs">⌕</span>
          </div>
        </form>

        <nav className="flex-1 overflow-y-auto px-3 pb-3">
          <div className="space-y-0.5">
            {MAIN.map((item) => (
              <Link key={item.href} href={item.href} className="navlink" data-active={active(item.href)}>
                <span className="flex w-4 shrink-0 justify-center text-faint">{<Icon name={item.icon} />}</span>
                {item.label}
              </Link>
            ))}
          </div>

          {projects.length > 0 && (
            <>
              <p className="eyebrow mt-5 mb-1.5 px-2" style={{ fontSize: '0.625rem' }}>Projects</p>
              <div className="space-y-0.5">
                {projects.map((p) => (
                  <Link key={p.key} href={`/p/${p.key}`} className="navlink" data-active={path.startsWith(`/p/${p.key}`)}>
                    <span
                      className="mono flex h-4 w-4 shrink-0 items-center justify-center rounded text-[8px] font-bold"
                      style={{ background: `hsl(${p.hue} 70% 55% / 0.22)`, color: `hsl(${p.hue} 80% 70%)` }}
                    >
                      {p.key.slice(0, 2)}
                    </span>
                    <span className="truncate">{p.name}</span>
                    {p.open_issues ? <span className="ml-auto text-[10px] text-faint">{p.open_issues}</span> : null}
                  </Link>
                ))}
              </div>
            </>
          )}

          <p className="eyebrow mt-5 mb-1.5 px-2" style={{ fontSize: '0.625rem' }}>Machine surface</p>
          <div className="space-y-0.5">
            {FOOT.map((item) => (
              <Link key={item.href} href={item.href} className="navlink" data-active={active(item.href)}>
                <span className="flex w-4 shrink-0 justify-center text-faint">{<Icon name={item.icon} />}</span>
                {item.label}
              </Link>
            ))}
          </div>

          {actor.is_admin && (
            <>
              <p className="eyebrow mt-5 mb-1.5 px-2" style={{ fontSize: '0.625rem' }}>Admin</p>
              <div className="space-y-0.5">
                {ADMIN.map((item) => (
                  <Link key={item.href} href={item.href} className="navlink" data-active={active(item.href)}>
                    <span className="flex w-4 shrink-0 justify-center text-faint">{<Icon name={item.icon} />}</span>
                    {item.label}
                  </Link>
                ))}
              </div>
            </>
          )}
        </nav>

        <div className="border-t hairline p-3">
          <div className="flex items-center gap-2.5">
            <Avatar handle={actor.handle} name={actor.display_name} kind={actor.kind} hue={actor.avatar_hue} size={30} />
            <Link href="/settings/account" className="min-w-0 flex-1">
              <p className="truncate text-[13px] font-medium leading-tight">{actor.display_name}</p>
              <p className="mono truncate text-[10px] text-faint">@{actor.handle}{actor.is_admin ? ' · admin' : ''}</p>
            </Link>
            <ThemeToggle compact />
            <form action="/api/auth/logout" method="post">
              <button className="btn btn-ghost btn-sm !px-1.5" title="Sign out" type="submit">⏻</button>
            </form>
          </div>
        </div>
      </aside>

    </>
  );
}
