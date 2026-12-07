import Link from 'next/link';
import { createTeamAction } from '@/app/actions';
import { q } from '@/lib/db';
import { requireActor } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Avatar, Empty, Panel } from '@/components/ui';
import { WorkflowBar } from '@/components/WorkflowBar';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Teams' };

interface TeamRow {
  id: string; key: string; name: string; description: string | null; hue: number;
  open_issues: number;
  // Where this team's open work sits in the workflow, in workflow order. The
  // card's headline number said only "7 open", which is the same sentence for a
  // team with nothing started and a team with everything in review.
  slices: Array<{ name: string; count: number; category: string }>;
  members: Array<{
    handle: string; display_name: string; kind: string; role: string; avatar_hue: number;
    held: number; assigned: number;
  }>;
}

export default async function TeamsPage() {
  await requireActor('/teams');
  const teams = await q<TeamRow>(
    `select t.*,
            (select coalesce(json_agg(json_build_object(
               'handle', a.handle, 'display_name', a.display_name, 'kind', a.kind,
               'role', tm.role, 'avatar_hue', a.avatar_hue,
               'held', (select count(*) from squareup.issues hi
                          join squareup.statuses hs on hs.id = hi.status_id
                         where hi.team_id = t.id and hi.claim_actor_id = a.id
                           and hs.category <> 'done'),
               'assigned', (select count(*) from squareup.issues ai
                              join squareup.statuses as_ on as_.id = ai.status_id
                             where ai.team_id = t.id and ai.assignee_id = a.id
                               and as_.category <> 'done'))
               order by tm.role, a.handle), '[]'::json)
               from squareup.team_members tm join squareup.actors a on a.id = tm.actor_id
              where tm.team_id = t.id) as members,
            (select coalesce(json_agg(json_build_object(
               'name', x.name, 'count', x.n, 'category', x.category) order by x.position), '[]'::json)
               from (select s.name, s.category, min(s.position) as position, count(*)::int as n
                       from squareup.issues i join squareup.statuses s on s.id = i.status_id
                      where i.team_id = t.id and s.category <> 'done'
                      group by s.name, s.category) x) as slices,
            (select count(*) from squareup.issues i join squareup.statuses s on s.id = i.status_id
              where i.team_id = t.id and s.category <> 'done')::int as open_issues
       from squareup.teams t order by lower(t.name)`);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Mixed crews"
        title="Teams"
        subtitle="A team's members are people and agents together, so assigning to a team and an agent picking it up are one model."
      />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="grid gap-3 sm:grid-cols-2">
          {teams.length === 0 && (
            <div className="sm:col-span-2">
              <Panel><Empty title="No teams yet" hint="Create one on the right, then add people and agents to it." /></Panel>
            </div>
          )}
          {teams.map((t) => (
            <Link key={t.id} href={`/teams/${t.key}`} className="glass card-lift sheen rounded-2xl p-4">
              <div className="mb-2 flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ background: `hsl(${t.hue} 72% 58%)`, boxShadow: `0 0 10px hsl(${t.hue} 72% 58%)` }} />
                <p className="display text-[15px]">{t.name}</p>
                <span className="mono ml-auto text-[10px] text-faint">{t.key}</span>
              </div>
              {t.description && <p className="mb-3 line-clamp-2 text-[12px] text-dim">{t.description}</p>}
              {/* The team's open work in workflow order. "12 open" reads the same
                  for a team with nothing started and a team with everything in
                  review; the bar separates them at a glance, which is the whole
                  complaint about this page. Same component and validated ramps
                  as Perspective, rather than a second palette. */}
              {t.open_issues > 0 && (
                <div className="mb-3">
                  <WorkflowBar slices={t.slices ?? []} />
                </div>
              )}

              <div className="mb-3 flex flex-wrap items-center gap-1.5">
                {(t.members ?? []).slice(0, 8).map((m) => (
                  <span key={m.handle} className="relative inline-flex" title={
                    m.held || m.assigned
                      ? `${m.display_name}: ${m.held} held, ${m.assigned} assigned`
                      : `${m.display_name}: nothing on them in this team`}>
                    <Avatar handle={m.handle} name={m.display_name} kind={m.kind} hue={m.avatar_hue} size={24} />
                    {/* A count only where there IS one. Across the board today just
                        5 of 106 open items are claimed and 1 is assigned, so a bar
                        per member would be a row of empty tracks: the honest
                        rendering of "nobody is on this" is nothing, not a zero.
                        Solid means a held claim, muted means assigned but not
                        taken, which is the gap worth seeing. The footer counts
                        both, so the badge must too or the card contradicts
                        itself. */}
                    {m.held + m.assigned > 0 && (
                      <span
                        className="mono absolute -bottom-1 -right-1 flex h-[13px] min-w-[13px] items-center justify-center rounded-full px-[3px] text-[8px] font-medium"
                        style={{
                          background: m.held > 0 ? 'rgb(var(--tone-claim))' : 'rgb(var(--tone-muted))',
                          color: 'rgb(var(--on-accent))',
                        }}
                      >{m.held + m.assigned}</span>
                    )}
                  </span>
                ))}
                {(t.members ?? []).length === 0 && <span className="text-[11px] text-faint">No members yet</span>}
              </div>
              <p className="text-[11px] text-faint">
                {(t.members ?? []).filter((m) => m.kind === 'human').length} people ·{' '}
                {(t.members ?? []).filter((m) => m.kind === 'agent').length} agents · {t.open_issues} open
                {t.open_issues > 0 && (() => {
                  const on = (t.members ?? []).reduce((n, m) => n + m.held + m.assigned, 0);
                  return on === 0
                    ? <> · <span style={{ color: 'rgb(var(--tone-warn-ink))' }}>nobody on any of it</span></>
                    : <> · {on} being worked</>;
                })()}
              </p>
            </Link>
          ))}
        </div>

        <Panel title="New team">
          <form action={createTeamAction} className="space-y-3">
            <div>
              <label className="label" htmlFor="tkey">Key</label>
              <input id="tkey" name="key" required className="field mono" placeholder="ingest" />
            </div>
            <div>
              <label className="label" htmlFor="tname">Name</label>
              <input id="tname" name="name" required className="field" placeholder="Ingest crew" />
            </div>
            <div>
              <label className="label" htmlFor="tdesc">Description</label>
              <textarea id="tdesc" name="description" rows={3} className="field" placeholder="What this crew owns." />
            </div>
            <div>
              <label className="label" htmlFor="thue">Colour</label>
              <input id="thue" name="hue" type="range" min={0} max={360} defaultValue={205} className="w-full" />
            </div>
            <button type="submit" className="btn btn-primary w-full">Create team</button>
          </form>
        </Panel>
      </div>
    </div>
  );
}
