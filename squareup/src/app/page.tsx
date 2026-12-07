import Link from 'next/link';
import { q } from '@/lib/db';
import { INTEGRATION_HANDLES } from '@/lib/integration-actors';
import { listIssues, listProjects, recentActivity } from '@/lib/model';
import { workflowShare, sprintOverview } from '@/lib/perspective';
import { requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Avatar, Empty, Panel, Stat, timeAgo } from '@/components/ui';
import { listPendingActions } from '@/lib/pending-actions';
import { CaseActions } from '@/components/CaseActions';
import { WorkflowBar } from '@/components/WorkflowBar';
import { SprintOverview } from '@/components/SprintOverview';

export const dynamic = 'force-dynamic';

const VERB: Record<string, string> = {
  'issue.created': 'created', 'issue.updated': 'updated', 'issue.transitioned': 'moved',
  'issue.claimed': 'claimed', 'issue.released': 'released', 'issue.assigned': 'assigned',
  'issue.commented': 'commented on', 'issue.linked': 'linked', 'issue.code_linked': 'attached code to',
  'issue.code_unlinked': 'detached code from',
  'sprint.started': 'started sprint', 'sprint.completed': 'completed sprint', 'sprint.created': 'created sprint',
  'vcs.mentioned': 'saw a VCS event on', 'vcs.issue_intake': 'filed from a forge issue',
  'project.created': 'created project',
  'actor.created': 'registered', 'api_key.created': 'minted a key', 'api_key.revoked': 'revoked a key',
  'issue.attached': 'attached a file to', 'issue.sprint_changed': 'moved sprint for',
  'chat.message': 'said in chat on',
};

export default async function Dashboard() {
  const { actor: actor, scope } = await requireScope('/');

  const [mine, claims, unblocked, projects, activity, counts, agents, pending, workflow, sprints] = await Promise.all([
    listIssues({ scope,  assignee: actor.handle, statusCategory: ['todo', 'in_progress'], order: 'priority', limit: 12 }),
    listIssues({ scope,  claimed: 'yes', order: 'updated', limit: 8 }),
    listIssues({ scope,  claimed: 'no', unblocked: true, statusCategory: ['todo'], order: 'priority', limit: 8 }),
    listProjects(scope),
    recentActivity(scope, 18),
    q<{ total: number; open: number; in_progress: number; done_week: number; claimed: number }>(
      `select count(*)::int as total,
              count(*) filter (where s.category <> 'done')::int as open,
              count(*) filter (where s.category = 'in_progress')::int as in_progress,
              count(*) filter (where i.resolved_at > now() - interval '7 days')::int as done_week,
              count(*) filter (where i.claim_actor_id is not null)::int as claimed
         from squareup.issues i join squareup.statuses s on s.id = i.status_id`),
    q<{ handle: string; display_name: string; avatar_hue: number; last_seen_at: string | null; held: number }>(
      `select a.handle, a.display_name, a.avatar_hue, a.last_seen_at,
              (select count(*) from squareup.issues i where i.claim_actor_id = a.id)::int as held
         from squareup.actors a where a.kind = 'agent' and a.active and lower(a.handle) <> all($1::text[])
         order by a.last_seen_at desc nulls last limit 8`, [INTEGRATION_HANDLES]),
    listPendingActions().catch(() => []),
    workflowShare(scope).catch(() => []),
    sprintOverview(scope).catch(() => []),
  ]);

  const c = counts[0] ?? { total: 0, open: 0, in_progress: 0, done_week: 0, claimed: 0 };
  const hr = new Date().getHours();
  const greeting = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
        title={<>{greeting}, <span className="accent">{actor.display_name.split(' ')[0]}</span></>}
        subtitle="Everything the fleet is holding, in one place. Humans and agents on the same board."
        actions={<Link href="/new" className="btn btn-primary">New issue</Link>}
      />

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Open" value={c.open} />
        <Stat label="In flight" value={c.in_progress} tone="#29A8E0" />
        <Stat label="Claimed" value={c.claimed} tone="rgb(var(--tone-claim-ink))" />
        <Stat label="Approvals" value={pending.length} tone={pending.length ? "rgb(var(--tone-warn-ink))" : undefined} />
        <Stat label="Done, 7d" value={c.done_week} tone="rgb(var(--tone-good))" />
        <Stat label="Total" value={c.total} />
      </div>

      <div className="grid gap-5 lg:grid-cols-3 items-start">
        <div className="space-y-5 lg:col-span-2">
          <Panel title="Where the work sits">
            {workflow.length > 0
              ? <WorkflowBar slices={workflow.map((sl) => ({ name: sl.name, count: sl.count, category: sl.category }))} />
              : <p className="text-[12px] text-faint">No open work to chart.</p>}
          </Panel>
          <Panel
            title="Assigned to you"
            pad={false}
            action={<Link href="/my-work" className="btn btn-ghost btn-sm">All my work</Link>}
          >
            <IssueList issues={mine} showProject empty="Nothing assigned to you." emptyHint="Grab something from Up for grabs." />
          </Panel>

          <Panel
            title="Up for grabs"
            pad={false}
            action={<span className="text-[11px] text-faint">unclaimed, nothing blocking</span>}
          >
            <IssueList issues={unblocked} showProject empty="Nothing unblocked and unclaimed." emptyHint="Every open ticket is either held or waiting on something." />
          </Panel>

          <Panel title="Held right now" pad={false} action={<span className="text-[11px] text-faint">atomic claims</span>}>
            <IssueList issues={claims} showProject empty="No live claims." emptyHint="A claim is a real lock here, not a comment." />
          </Panel>
        </div>

        <div className="space-y-5">
          <Panel title="Sprints" pad={false}>
            {sprints.length > 0
              ? <div className="p-4"><SprintOverview sprints={sprints} /></div>
              : <p className="px-4 py-6 text-[12px] text-faint">No sprints running.</p>}
          </Panel>
          {pending.length > 0 && (
            <Panel
              title={`Pending approvals (${pending.length})`}
              action={<Link href="/actions" className="btn btn-ghost btn-sm">Review all</Link>}
            >
              <CaseActions initial={pending as never} me={{ handle: actor.handle, kind: actor.kind }} showCase />
            </Panel>
          )}
          <Panel title="Projects" pad={false}>
            {projects.length === 0 ? (
              <Empty title="No projects yet" hint="Create one to get started." />
            ) : (
              <div className="divide-y" style={{ borderColor: 'rgb(var(--hairline) / var(--hairline-a))' }}>
                {projects.map((p) => (
                  <Link key={p.id} href={`/p/${p.key}`} className="flex items-center gap-3 px-4 py-2.5 row-hover">
                    <span className="mono flex h-7 w-7 items-center justify-center rounded-lg text-[10px] font-bold"
                      style={{ background: `hsl(${p.hue} 70% 55% / 0.2)`, color: `hsl(${p.hue} 80% 70%)` }}>
                      {p.key.slice(0, 2)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-medium">{p.name}</p>
                      <p className="mono text-[10px] text-faint">{p.key}</p>
                    </div>
                  </Link>
                ))}
              </div>
            )}
            <div className="border-t hairline p-3">
              <Link href="/projects" className="btn btn-glass btn-sm w-full">Manage projects</Link>
            </div>
          </Panel>

          <Panel title="Agents" pad={false} action={<Link href="/people" className="btn btn-ghost btn-sm">All</Link>}>
            {agents.length === 0 ? (
              <Empty title="No agents registered" hint="Register one on the People page, then mint it a key." />
            ) : (
              <div className="divide-y" style={{ borderColor: 'rgb(var(--hairline) / var(--hairline-a))' }}>
                {agents.map((a) => (
                  <Link key={a.handle} href={`/people/${a.handle}`} className="flex items-center gap-2.5 px-4 py-2 row-hover">
                    <Avatar handle={a.handle} name={a.display_name} kind="agent" hue={a.avatar_hue} size={22} />
                    <span className="mono min-w-0 flex-1 truncate text-[12px]">{a.handle}</span>
                    {a.held > 0 && <span className="chip" style={{ fontSize: '0.625rem' }}>{a.held} held</span>}
                    <span className="text-[10px] text-faint">{a.last_seen_at ? timeAgo(a.last_seen_at) : 'never'}</span>
                  </Link>
                ))}
              </div>
            )}
          </Panel>

          <Panel title="Activity" pad={false}>
            <div className="max-h-[420px] overflow-y-auto">
              {activity.length === 0 ? (
                <Empty title="Nothing yet" />
              ) : (
                activity.map((e) => {
                  const ev = e as Record<string, unknown>;
                  return (
                    <div key={String(ev.id)} className="flex items-start gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0">
                      <Avatar handle={ev.handle as string} name={ev.display_name as string} kind={ev.actor_kind as string} hue={Number(ev.avatar_hue ?? 205)} size={20} />
                      <div className="min-w-0 flex-1">
                        <p className="text-[12px] leading-snug">
                          <span className="font-medium">{(ev.handle as string) ?? 'system'}</span>{' '}
                          <span className="text-dim">{VERB[String(ev.kind)] ?? String(ev.kind)}</span>{' '}
                          {ev.issue_key ? (
                            <Link href={`/t/${ev.issue_key}`} className="mono accent hover:underline">{String(ev.issue_key)}</Link>
                          ) : (
                            <span className="text-dim">{String(ev.to_value ?? '')}</span>
                          )}
                          {ev.field === 'status' && ev.to_value ? <span className="text-dim"> to {String(ev.to_value)}</span> : null}
                        </p>
                        <p className="text-[10px] text-faint">{timeAgo(ev.created_at as string)}</p>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
