import Link from 'next/link';
import { createProjectAction } from '@/app/actions';
import { q } from '@/lib/db';
import { listProjects } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Empty, Panel, ProgressBar } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Projects' };

export default async function ProjectsPage() {
  const { scope } = await requireScope('/projects');
  const [projects, counts] = await Promise.all([
    listProjects(scope, true),
    q<{ project_id: string; open: number; total: number; done: number; agents: number }>(
      `select i.project_id,
              count(*) filter (where s.category <> 'done')::int as open,
              count(*)::int as total,
              count(*) filter (where s.category = 'done')::int as done,
              count(distinct i.claim_actor_id)::int as agents
         from squareup.issues i join squareup.statuses s on s.id = i.status_id group by i.project_id`),
  ]);
  const byId = new Map(counts.map((c) => [c.project_id, c]));

  return (
    <div className="animate-rise">
      <PageHeader eyebrow="Workspace" title="Projects" subtitle="Each project carries its own workflow, sprints and board." />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="grid gap-3 sm:grid-cols-2">
          {projects.length === 0 && (
            <div className="sm:col-span-2">
              <Panel><Empty title="No projects yet" hint="Create the first one on the right. The bids lane is the recommended pilot." /></Panel>
            </div>
          )}
          {projects.map((p) => {
            const c = byId.get(p.id) ?? { open: 0, total: 0, done: 0, agents: 0 };
            return (
              <Link key={p.id} href={`/p/${p.key}`} className="glass card-lift sheen rounded-2xl p-4">
                <div className="mb-3 flex items-center gap-3">
                  <span className="mono flex h-10 w-10 items-center justify-center rounded-xl text-sm font-bold"
                    style={{ background: `hsl(${p.hue} 70% 55% / 0.2)`, color: `hsl(${p.hue} 80% 70%)`, border: `1px solid hsl(${p.hue} 70% 55% / 0.35)` }}>
                    {p.key.slice(0, 2)}
                  </span>
                  <div className="min-w-0">
                    <p className="display truncate text-[15px]">{p.name}</p>
                    <p className="mono text-[11px] text-faint">{p.key}{p.archived ? ' · archived' : ''}</p>
                  </div>
                </div>
                {p.description && <p className="mb-3 line-clamp-2 text-[12px] leading-relaxed text-dim">{p.description}</p>}
                <div className="mb-2 flex items-baseline gap-3 text-[11px] text-faint">
                  <span><b className="text-[13px] text-ink">{c.open}</b> open</span>
                  <span><b className="text-[13px] text-ink">{c.done}</b> done</span>
                  <span className="ml-auto">{c.total ? Math.round((c.done / c.total) * 100) : 0}%</span>
                </div>
                <ProgressBar value={c.done} total={c.total} tone={`hsl(${p.hue} 75% 58%)`} />
              </Link>
            );
          })}
        </div>

        <Panel title="New project">
          <form action={createProjectAction} className="space-y-3">
            <div>
              <label className="label" htmlFor="pkey">Key</label>
              <input id="pkey" name="key" required pattern="[A-Za-z][A-Za-z0-9]{1,9}" className="field mono uppercase" placeholder="BIDS" />
              <p className="mt-1 text-[11px] text-faint">2 to 10 letters or digits. Issues become BIDS-1, BIDS-2 and so on.</p>
            </div>
            <div>
              <label className="label" htmlFor="pname">Name</label>
              <input id="pname" name="name" required className="field" placeholder="Government bid pipeline" />
            </div>
            <div>
              <label className="label" htmlFor="pdesc">Description</label>
              <textarea id="pdesc" name="description" rows={3} className="field" placeholder="What this project covers." />
            </div>
            <div>
              <label className="label" htmlFor="phue">Accent</label>
              <input id="phue" name="hue" type="range" min={0} max={360} defaultValue={205} className="w-full" />
            </div>
            <button type="submit" className="btn btn-primary w-full">Create project</button>
            <p className="text-[11px] leading-relaxed text-faint">
              A new project is seeded with the default workflow: Open, In Progress, Blocked, In Review, Done, Closed. Edit it later in project settings.
            </p>
          </form>
        </Panel>
      </div>
    </div>
  );
}
