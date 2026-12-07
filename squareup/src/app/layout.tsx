import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import { currentActor } from '@/lib/auth';
import { scopeFor } from '@/lib/access';
import { listProjects } from '@/lib/model';
import { q } from '@/lib/db';
import { Nav } from '@/components/Nav';
import { RouteProgress } from '@/components/RouteProgress';
import { Toaster } from '@/components/Toaster';
import { TopBar } from '@/components/TopBar';
import { listPendingActions } from '@/lib/pending-actions';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'SquareUP', template: '%s · SquareUP' },
  description: 'Agent-native work tracker where humans and machines share one workspace.',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: '#0E63C6', width: 'device-width', initialScale: 1 };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The public share view is chrome-free even for a signed-in viewer: the link
  // grants one room, and a sidebar listing every project would overstate it.
  const path = (await headers()).get('x-squareup-path') ?? '';
  const bare = path.startsWith('/s/');

  let actor = null;
  let projects: Array<{ key: string; name: string; hue: number; open_issues: number }> = [];
  let pendingApprovals = 0;
  try {
    actor = bare ? null : await currentActor();
    if (actor) {
      const scope = await scopeFor(actor);
      const [list, counts] = await Promise.all([
        listProjects(scope),
        q<{ project_id: string; open: number }>(
          `select i.project_id, count(*) filter (where s.category <> 'done')::int as open
             from squareup.issues i join squareup.statuses s on s.id = i.status_id group by i.project_id`),
      ]);
      const byId = new Map(counts.map((c) => [c.project_id, c.open]));
      projects = list.map((p) => ({ key: p.key, name: p.name, hue: p.hue, open_issues: byId.get(p.id) ?? 0 }));
      pendingApprovals = (await listPendingActions().catch(() => [])).length;
    }
  } catch {
    // A cold database must still render the login page.
  }

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Applied before first paint so an explicit theme choice never flashes
            the other one. Wrapped because a blocked localStorage throws on read. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem('squareup-theme');if(t!=='light'&&t!=='dark')t='light';document.documentElement.setAttribute('data-theme',t);}catch(e){document.documentElement.setAttribute('data-theme','light');}`,
          }}
        />
      </head>
      <body>
        <RouteProgress />
        <Toaster />
        {actor ? (
          <>
            <Nav projects={projects} actor={actor} />
            <main className="min-h-screen lg:pl-[248px]">
              <TopBar projects={projects.map((p) => ({ key: p.key, name: p.name }))} pendingApprovals={pendingApprovals} />
              <div className="w-full px-4 pb-8 pt-5 sm:px-6 lg:px-8 2xl:px-10">{children}</div>
            </main>
          </>
        ) : (
          <main className="min-h-screen">{children}</main>
        )}
      </body>
    </html>
  );
}
