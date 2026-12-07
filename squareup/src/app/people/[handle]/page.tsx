import Link from 'next/link';
import { notFound } from 'next/navigation';
import { q, q1 } from '@/lib/db';
import { listIssues } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Avatar, Panel, Stat, timeAgo } from '@/components/ui';
import { AgentCardPanel } from '@/components/AgentCard';
import { getCardSoft } from '@/lib/agent-cards';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  return { title: `@${handle}` };
}

export default async function ActorPage({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  const { scope } = await requireScope(`/people/${handle}`);
  const actor = await q1<{
    id: string; handle: string; display_name: string; kind: string; title: string | null;
    email: string | null; avatar_hue: number; is_admin: boolean; created_at: string; last_seen_at: string | null;
  }>(`select id, handle, display_name, kind, title, email, avatar_hue, is_admin, created_at, last_seen_at
        from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!actor) notFound();

  const [assigned, claims, reported, teams, keys, activity, card] = await Promise.all([
    listIssues({ scope,  assignee: actor.handle, statusCategory: ['todo', 'in_progress'], order: 'priority', limit: 50 }),
    listIssues({ scope,  claimant: actor.handle, claimed: 'yes', limit: 50 }),
    listIssues({ scope,  reporter: actor.handle, order: 'updated', limit: 20 }),
    q<{ key: string; name: string; role: string }>(
      `select t.key, t.name, tm.role from squareup.teams t
         join squareup.team_members tm on tm.team_id = t.id where tm.actor_id = $1`, [actor.id]),
    q<{ n: number }>(`select count(*)::int as n from squareup.api_keys where actor_id = $1 and revoked_at is null`, [actor.id]),
    q(`select e.id, e.kind, e.created_at, i.key as issue_key from squareup.events e
         left join squareup.issues i on i.id = e.issue_id
        where e.actor_id = $1 order by e.id desc limit 20`, [actor.id]),
    // Agents only: a person is accountable the way people already are, and a
    // "probation" badge on a human would read as a failed qualification they
    // were never asked to take (SQ-1514).
    // Soft: a card read that fails must not take out the whole person page,
    // which is also the page somebody is on when they need to find the operator.
    actor.kind === 'agent' ? getCardSoft(actor.id) : Promise.resolve(null),
  ]);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={actor.kind === 'agent' ? 'Agent' : 'Person'}
        title={
          <span className="flex items-center gap-3">
            <Avatar handle={actor.handle} name={actor.display_name} kind={actor.kind} hue={actor.avatar_hue} size={38} />
            {actor.display_name}
          </span>
        }
        subtitle={
          <>
            <span className="mono">@{actor.handle}</span>
            {actor.title ? ` · ${actor.title}` : ''}
            {actor.is_admin ? ' · admin' : ''}
            {actor.last_seen_at ? ` · last seen ${timeAgo(actor.last_seen_at)}` : ' · never seen'}
          </>
        }
      />

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Open assigned" value={assigned.length} />
        <Stat label="Claims held" value={claims.length} tone="rgb(var(--tone-claim-ink))" />
        <Stat label="Reported" value={reported.length} />
        <Stat label="Active keys" value={keys[0]?.n ?? 0} />
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="space-y-5">
          <Panel title="Claims held" pad={false}>
            <IssueList issues={claims} showProject empty="Holding nothing." />
          </Panel>
          <Panel title="Assigned and open" pad={false}>
            <IssueList issues={assigned} showProject empty="Nothing assigned." />
          </Panel>
          <Panel title="Reported" pad={false}>
            <IssueList issues={reported} showProject empty="Nothing filed." />
          </Panel>
        </div>
        <div className="space-y-4">
          {actor.kind === 'agent' ? <AgentCardPanel handle={actor.handle} card={card ?? null} unreadable={card === undefined} /> : null}
          <Panel title="Teams">
            {teams.length === 0 ? <p className="text-[12px] text-faint">Not on a team.</p> : (
              <div className="space-y-1.5">
                {teams.map((t) => (
                  <Link key={t.key} href={`/teams/${t.key}`} className="flex items-center gap-2 text-[13px] hover:accent">
                    <span className="truncate">{t.name}</span>
                    {t.role === 'lead' && <span className="chip" style={{ fontSize: '0.5625rem' }}>lead</span>}
                  </Link>
                ))}
              </div>
            )}
          </Panel>
          <Panel title="Recent activity" pad={false}>
            {activity.length === 0 ? <p className="px-4 py-5 text-center text-[12px] text-faint">Nothing yet.</p> : activity.map((ev) => {
              const e = ev as Record<string, unknown>;
              return (
                <div key={String(e.id)} className="flex items-center gap-2 border-b hairline px-4 py-2 text-[12px] last:border-b-0">
                  <span className="text-dim">{String(e.kind).replace(/^\w+\./, '')}</span>
                  {e.issue_key ? <Link href={`/t/${e.issue_key}`} className="mono accent hover:underline">{String(e.issue_key)}</Link> : null}
                  <span className="ml-auto text-[10px] text-faint">{timeAgo(e.created_at as string)}</span>
                </div>
              );
            })}
          </Panel>
        </div>
      </div>
    </div>
  );
}
