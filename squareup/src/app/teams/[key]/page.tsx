import Link from 'next/link';
import { notFound } from 'next/navigation';
import { teamMemberAction } from '@/app/actions';
import { q, q1 } from '@/lib/db';
import { listIssues } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Avatar, Panel, Stat } from '@/components/ui';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return { title: `Team ${key}` };
}

export default async function TeamPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { scope } = await requireScope(`/teams/${key}`);
  const team = await q1<{ id: string; key: string; name: string; description: string | null; hue: number }>(
    `select * from squareup.teams where lower(key) = lower($1)`, [key]);
  if (!team) notFound();

  const [members, candidates, open, done] = await Promise.all([
    q<{ handle: string; display_name: string; kind: string; role: string; avatar_hue: number; held: number }>(
      `select a.handle, a.display_name, a.kind, tm.role, a.avatar_hue,
              (select count(*) from squareup.issues i where i.claim_actor_id = a.id)::int as held
         from squareup.team_members tm join squareup.actors a on a.id = tm.actor_id
        where tm.team_id = $1 order by tm.role, lower(a.handle)`, [team.id]),
    q<{ handle: string; display_name: string; kind: string }>(
      `select handle, display_name, kind from squareup.actors a
        where a.active and not exists (select 1 from squareup.team_members tm where tm.team_id = $1 and tm.actor_id = a.id)
        order by kind, lower(handle)`, [team.id]),
    listIssues({ scope,  team: team.key, statusCategory: ['todo', 'in_progress'], order: 'priority', limit: 200 }),
    listIssues({ scope,  team: team.key, statusCategory: ['done'], order: 'updated', limit: 30 }),
  ]);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Team"
        title={team.name}
        subtitle={team.description ?? `Everything assigned to ${team.key}. Any member, human or agent, can claim it.`}
        actions={<Link href={`/new?team=${team.key}`} className="btn btn-primary">New issue</Link>}
      />

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Open" value={open.length} />
        <Stat label="People" value={members.filter((m) => m.kind === 'human').length} />
        <Stat label="Agents" value={members.filter((m) => m.kind === 'agent').length} tone="rgb(var(--tone-claim-ink))" />
        <Stat label="Held" value={members.reduce((n, m) => n + m.held, 0)} />
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="space-y-5">
          <Panel title={`Open work (${open.length})`} pad={false}>
            <IssueList issues={open} showProject empty="Nothing open for this team." />
          </Panel>
          <Panel title="Recently done" pad={false}>
            <IssueList issues={done} showProject empty="Nothing completed yet." />
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title={`Members (${members.length})`} pad={false}>
            {members.length === 0 && <p className="px-4 py-5 text-center text-[12px] text-faint">Nobody on this team yet.</p>}
            {members.map((m) => (
              <div key={m.handle} className="flex items-center gap-2.5 border-b hairline px-3.5 py-2.5 last:border-b-0">
                <Avatar handle={m.handle} name={m.display_name} kind={m.kind} hue={m.avatar_hue} size={26} />
                <Link href={`/people/${m.handle}`} className="min-w-0 flex-1 truncate text-[13px] hover:accent">{m.display_name}</Link>
                {m.role === 'lead' && <span className="chip" style={{ fontSize: '0.5625rem' }}>lead</span>}
                <form action={teamMemberAction}>
                  <input type="hidden" name="team" value={team.key} />
                  <input type="hidden" name="handle" value={m.handle} />
                  <input type="hidden" name="op" value="remove" />
                  <button type="submit" className="btn btn-ghost btn-sm !px-1 text-[10px]" title="Remove">✕</button>
                </form>
              </div>
            ))}
            <form action={teamMemberAction} className="space-y-1.5 border-t hairline p-2.5">
              <input type="hidden" name="team" value={team.key} />
              <select name="handle" required className="field text-[12px]" defaultValue="">
                <option value="" disabled>Add a member…</option>
                {candidates.map((c) => <option key={c.handle} value={c.handle}>{c.display_name} ({c.kind})</option>)}
              </select>
              <select name="role" className="field text-[12px]" defaultValue="member">
                <option value="member">member</option>
                <option value="lead">lead</option>
              </select>
              <button type="submit" className="btn btn-glass btn-sm w-full">Add</button>
            </form>
          </Panel>
        </div>
      </div>
    </div>
  );
}
