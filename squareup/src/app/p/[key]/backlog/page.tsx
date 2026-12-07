import Link from 'next/link';
import { moveIssueAction } from '@/app/actions';
import { getProject, listIssues, listSprints, sprintStats } from '@/lib/model';
import { optionalScope, requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Empty, Panel, ProgressBar } from '@/components/ui';
import { projectTabs } from '../tabs';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const scope = await optionalScope();
  return { title: `${key.toUpperCase()} backlog` };
}

export default async function BacklogPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { scope } = await requireScope(`/p/${key}`);
  const project = (await getProject(key, scope))!;
  const sprints = (await listSprints(project.id)).filter((s) => s.state !== 'completed');

  const [backlog, ...sprintIssues] = await Promise.all([
    listIssues({ scope,  project: project.key, backlog: true, order: 'rank', limit: 500 }),
    ...sprints.map((s) => listIssues({ scope,  project: project.key, sprint: s.id, order: 'rank', limit: 500 })),
  ]);
  const stats = await Promise.all(sprints.map((s) => sprintStats(s.id)));

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={project.key}
        title="Backlog"
        subtitle="Unscheduled work, and what each open sprint is carrying."
        tabs={projectTabs(project.key, 'backlog')}
        actions={<Link href={`/new?project=${project.key}`} className="btn btn-primary">New issue</Link>}
      />

      <div className="space-y-5">
        {sprints.map((s, idx) => {
          const items = sprintIssues[idx] ?? [];
          const targets = sprints.filter((o) => o.id !== s.id);
          return (
            <Panel
              key={s.id}
              pad={false}
              title={
                <div className="flex items-baseline gap-2">
                  <h2 className="display text-[15px]">{s.name}</h2>
                  <span className="chip" style={
                    s.state === 'active'
                      ? { background: 'rgb(var(--tone-claim) / 0.16)', borderColor: 'rgb(var(--tone-claim) / 0.4)', color: 'rgb(var(--tone-claim-ink))' }
                      : {}
                  }>{s.state}</span>
                  <span className="text-[11px] text-faint">{stats[idx]?.done ?? 0}/{stats[idx]?.total ?? 0} done</span>
                </div>
              }
              action={<Link href={`/p/${project.key}/sprints/${s.id}`} className="btn btn-ghost btn-sm">Open sprint</Link>}
            >
              <div className="px-4 pt-3"><ProgressBar value={stats[idx]?.done ?? 0} total={stats[idx]?.total ?? 0} /></div>
              {items.length === 0 ? (
                <IssueList issues={[]} empty="Empty sprint." emptyHint="Pull work up from the backlog below." />
              ) : (
                <div>
                  {items.map((i) => (
                    <div key={i.id} className="flex items-center gap-2 border-b hairline last:border-b-0">
                      <div className="min-w-0 flex-1">
                        <IssueList issues={[i]} />
                      </div>
                      <form action={moveIssueAction} className="shrink-0 pr-3">
                        <input type="hidden" name="key" value={i.key} />
                        <select name="sprint_id" className="field !w-auto !py-1 text-[11px]" defaultValue="">
                          <option value="">Move to backlog</option>
                          {targets.map((o) => (
                            <option key={o.id} value={o.id}>{o.name}</option>
                          ))}
                        </select>
                        <button type="submit" className="btn btn-glass btn-sm ml-1.5">Go</button>
                      </form>
                    </div>
                  ))}
                </div>
              )}
            </Panel>
          );
        })}

        <Panel
          pad={false}
          title={<h2 className="display text-[15px]">Backlog <span className="text-faint">({backlog.length})</span></h2>}
          action={
            sprints.length > 0 ? (
              <span className="text-[11px] text-faint">use the row form to schedule</span>
            ) : (
              <Link href={`/p/${project.key}/sprints`} className="btn btn-ghost btn-sm">Create a sprint</Link>
            )
          }
        >
          {backlog.length === 0 ? (
            <Empty title="Backlog is empty" hint="Everything open is already scheduled." />
          ) : (
            <div>
              {backlog.map((i) => (
                <div key={i.id} className="flex items-center gap-2 border-b hairline last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <IssueList issues={[i]} />
                  </div>
                  {sprints.length > 0 && (
                    <form action={moveIssueAction} className="shrink-0 pr-3">
                      <input type="hidden" name="key" value={i.key} />
                      <select name="sprint_id" className="field !w-auto !py-1 text-[11px]" defaultValue="">
                        <option value="">Move to…</option>
                        {sprints.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </select>
                      <button type="submit" className="btn btn-glass btn-sm ml-1.5">Go</button>
                    </form>
                  )}
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
