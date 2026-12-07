import Link from 'next/link';
import { q } from '@/lib/db';
import { getProject, listIssues, listSprints, projectStatuses, recentActivity, sprintStats } from '@/lib/model';
import { optionalScope, requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Avatar, Empty, Panel, ProgressBar, Stat, alpha, timeAgo } from '@/components/ui';
import { projectTabs } from './tabs';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const scope = await optionalScope();
  const p = scope ? await getProject(key, scope) : null;
  return { title: p ? `${p.name}` : 'Project' };
}

export default async function ProjectOverview({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { scope } = await requireScope(`/p/${key}`);
  const project = (await getProject(key, scope))!;

  const [statuses, sprints, recent, counts, byStatus, byAssignee, activity] = await Promise.all([
    projectStatuses(project.id),
    listSprints(project.id),
    listIssues({ scope,  project: project.key, order: 'updated', limit: 10 }),
    q<{ total: number; open: number; done: number; claimed: number; points: string | null }>(
      `select count(*)::int as total,
              count(*) filter (where s.category <> 'done')::int as open,
              count(*) filter (where s.category = 'done')::int as done,
              count(*) filter (where i.claim_actor_id is not null)::int as claimed,
              sum(i.story_points) as points
         from squareup.issues i join squareup.statuses s on s.id = i.status_id where i.project_id = $1`, [project.id]),
    q<{ name: string; color: string; n: number }>(
      `select s.name, s.color, count(i.id)::int as n
         from squareup.statuses s left join squareup.issues i on i.status_id = s.id
        where s.project_id = $1 group by s.id, s.name, s.color, s.position order by s.position`, [project.id]),
    q<{ handle: string; display_name: string; kind: string; avatar_hue: number; n: number }>(
      `select a.handle, a.display_name, a.kind, a.avatar_hue, count(*)::int as n
         from squareup.issues i join squareup.actors a on a.id = i.assignee_id
         join squareup.statuses s on s.id = i.status_id
        where i.project_id = $1 and s.category <> 'done'
        group by a.id, a.handle, a.display_name, a.kind, a.avatar_hue order by n desc limit 8`, [project.id]),
    recentActivity(scope, 12, project.id),
  ]);

  const c = counts[0] ?? { total: 0, open: 0, done: 0, claimed: 0, points: null };
  const active = sprints.find((s) => s.state === 'active');
  const activeStats = active ? await sprintStats(active.id) : null;
  const maxCol = Math.max(1, ...byStatus.map((s) => s.n));

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={project.key}
        title={project.name}
        subtitle={project.description}
        tabs={projectTabs(project.key, 'overview')}
        actions={
          <>
            <Link href={`/new?project=${project.key}`} className="btn btn-primary">New issue</Link>
            <Link href={`/p/${project.key}/board`} className="btn btn-glass">Open board</Link>
          </>
        }
      />

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Open" value={c.open} />
        <Stat label="Done" value={c.done} tone="rgb(var(--tone-good))" />
        <Stat label="Claimed" value={c.claimed} tone="rgb(var(--tone-claim-ink))" />
        <Stat label="Points" value={c.points ? Number(c.points) : '0'} />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          {active && (
            <Panel
              title={`Active sprint · ${active.name}`}
              action={<Link href={`/p/${project.key}/sprints/${active.id}`} className="btn btn-ghost btn-sm">Open</Link>}
            >
              {active.goal && <p className="mb-3 text-[13px] text-dim">{active.goal}</p>}
              <div className="mb-2 flex items-baseline justify-between text-[12px]">
                <span className="text-dim">
                  {activeStats?.done ?? 0} of {activeStats?.total ?? 0} done
                  {activeStats?.points ? ` · ${Number(activeStats.done_points ?? 0)}/${Number(activeStats.points)} pts` : ''}
                </span>
                <span className="text-faint">
                  {active.end_date ? `ends ${new Date(active.end_date).toLocaleDateString()}` : 'no end date'}
                </span>
              </div>
              <ProgressBar value={activeStats?.done ?? 0} total={activeStats?.total ?? 0} />
            </Panel>
          )}

          <Panel title="Workflow" >
            <div className="space-y-2">
              {byStatus.map((s) => (
                <div key={s.name} className="flex items-center gap-3">
                  <span className="w-[92px] shrink-0 truncate text-[12px] text-dim">{s.name}</span>
                  <div className="h-5 flex-1 overflow-hidden rounded-md" style={{ background: 'rgb(var(--tint) / var(--glass-a))' }}>
                    <div className="h-full rounded-md transition-all"
                      style={{ width: `${(s.n / maxCol) * 100}%`, background: `linear-gradient(90deg, ${alpha(s.color, 0.8)}, ${alpha(s.color, 0.33)})` }} />
                  </div>
                  <span className="mono w-7 shrink-0 text-right text-[11px] text-faint">{s.n}</span>
                </div>
              ))}
            </div>
          </Panel>

          <Panel title="Recently touched" pad={false}>
            <IssueList issues={recent} empty="No issues in this project yet." emptyHint="Create the first one." />
          </Panel>
        </div>

        <div className="space-y-5">
          <Panel title="Open work by owner" pad={false}>
            {byAssignee.length === 0 ? (
              <Empty title="Nothing assigned" />
            ) : (
              byAssignee.map((a) => (
                <Link key={a.handle} href={`/p/${project.key}/board?assignee=${a.handle}`}
                  className="flex items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0 row-hover">
                  <Avatar handle={a.handle} name={a.display_name} kind={a.kind} hue={a.avatar_hue} size={24} />
                  <span className="min-w-0 flex-1 truncate text-[13px]">{a.display_name}</span>
                  <span className="chip">{a.n}</span>
                </Link>
              ))
            )}
          </Panel>

          <Panel title="Sprints" pad={false} action={<Link href={`/p/${project.key}/sprints`} className="btn btn-ghost btn-sm">All</Link>}>
            {sprints.length === 0 ? (
              <Empty title="No sprints" hint="Create one on the Sprints tab." />
            ) : (
              sprints.slice(0, 5).map((s) => (
                <Link key={s.id} href={`/p/${project.key}/sprints/${s.id}`}
                  className="flex items-center gap-2 border-b hairline px-4 py-2.5 last:border-b-0 row-hover">
                  <span className="min-w-0 flex-1 truncate text-[13px]">{s.name}</span>
                  <span className="chip" style={
                    s.state === 'active' ? { background: 'rgb(var(--tone-claim) / 0.16)', borderColor: 'rgb(var(--tone-claim) / 0.4)', color: 'rgb(var(--tone-claim-ink))' }
                      : s.state === 'completed' ? { background: 'rgb(var(--tone-good) / 0.14)', borderColor: 'rgb(var(--tone-good) / 0.4)', color: 'rgb(var(--tone-good-ink))' }
                        : {}
                  }>{s.state}</span>
                </Link>
              ))
            )}
          </Panel>

          <Panel title="Activity" pad={false}>
            {activity.length === 0 ? <Empty title="Quiet" /> : activity.map((e) => {
              const ev = e as Record<string, unknown>;
              return (
                <div key={String(ev.id)} className="border-b hairline px-4 py-2 text-[12px] last:border-b-0">
                  <span className="font-medium">{(ev.handle as string) ?? 'system'}</span>{' '}
                  <span className="text-dim">{String(ev.kind).replace(/^\w+\./, '')}</span>{' '}
                  {ev.issue_key ? <Link href={`/t/${ev.issue_key}`} className="mono accent hover:underline">{String(ev.issue_key)}</Link> : null}
                  <span className="ml-1 text-[10px] text-faint">{timeAgo(ev.created_at as string)}</span>
                </div>
              );
            })}
          </Panel>
        </div>
      </div>
    </div>
  );
}
