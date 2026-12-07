import Link from 'next/link';
import { createActorAction } from '@/app/actions';
import { q } from '@/lib/db';
import { requireActor } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Avatar, Panel, timeAgo } from '@/components/ui';
import { isIntegrationActor } from '@/lib/integration-actors';
import { AgentMaintenance } from '@/components/AgentMaintenance';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'People and agents' };

interface Row {
  handle: string; display_name: string; kind: string; title: string | null;
  avatar_hue: number; is_admin: boolean; last_seen_at: string | null;
  open_count: number; held: number; keys: number;
}

export default async function PeoplePage({ searchParams }: { searchParams: Promise<{ e?: string }> }) {
  const { e } = await searchParams;
  const me = await requireActor('/people');
  const actors = await q<Row>(
    `select a.handle, a.display_name, a.kind, a.title, a.avatar_hue, a.is_admin, a.last_seen_at,
            (select count(*) from squareup.issues i join squareup.statuses s on s.id = i.status_id
              where i.assignee_id = a.id and s.category <> 'done')::int as open_count,
            (select count(*) from squareup.issues i where i.claim_actor_id = a.id)::int as held,
            (select count(*) from squareup.api_keys k where k.actor_id = a.id and k.revoked_at is null)::int as keys
       from squareup.actors a where a.active order by a.kind, lower(a.handle)`);

  const humans = actors.filter((a) => a.kind === 'human');
  // Caver and the forge act under identities migrations created. They are not
  // workers, so they sit in their own section and out of the agent count (#450).
  const integrations = actors.filter((a) => a.kind === 'agent' && isIntegrationActor(a.handle));
  const agents = actors.filter((a) => a.kind === 'agent' && !isIntegrationActor(a.handle));

  const Card = ({ a }: { a: Row }) => (
    <Link href={`/people/${a.handle}`} className="glass card-lift sheen flex items-center gap-3 rounded-xl p-3.5">
      <Avatar handle={a.handle} name={a.display_name} kind={a.kind} hue={a.avatar_hue} size={36} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13.5px] font-medium">{a.display_name}</p>
        <p className="mono truncate text-[11px] text-faint">@{a.handle}{a.title ? ` · ${a.title}` : ''}</p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <div className="flex gap-1">
          {a.held > 0 && <span className="chip" style={{ background: 'rgb(var(--tone-claim) / 0.14)', borderColor: 'rgb(var(--tone-claim) / 0.4)', color: 'rgb(var(--tone-claim-ink))', fontSize: '0.5625rem' }}>{a.held} held</span>}
          {a.open_count > 0 && <span className="chip" style={{ fontSize: '0.5625rem' }}>{a.open_count} open</span>}
        </div>
        <span className="text-[10px] text-faint">{a.last_seen_at ? timeAgo(a.last_seen_at) : 'never seen'}</span>
      </div>
    </Link>
  );

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="One table, two kinds"
        title="People and agents"
        subtitle="Humans and machines are the same kind of actor here, so teams, assignment and chat never branch on kind."
      />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="space-y-5">
          <div>
            <p className="eyebrow mb-2">People ({humans.length})</p>
            <div className="grid gap-2.5 sm:grid-cols-2">{humans.map((a) => <Card key={a.handle} a={a} />)}</div>
          </div>
          <div>
            <p className="eyebrow mb-2">Agents ({agents.length})</p>
            <div className="mb-2.5"><AgentMaintenance agents={agents} isAdmin={me.is_admin} /></div>
            {agents.length === 0 ? (
              <Panel><p className="text-[12px] text-faint">No agents yet. Register one, then mint it an API key.</p></Panel>
            ) : (
              <div className="grid gap-2.5 sm:grid-cols-2">{agents.map((a) => <Card key={a.handle} a={a} />)}</div>
            )}
          </div>
          {integrations.length > 0 && (
            <div>
              <p className="eyebrow mb-2">Integrations ({integrations.length})</p>
              <div className="grid gap-2.5 sm:grid-cols-2">{integrations.map((a) => <Card key={a.handle} a={a} />)}</div>
              <p className="mt-2 text-[11px] leading-relaxed text-faint">
                Names an integration acts under, such as a detection source or a code host. They are not agents: nothing
                claims or signs in as them, and the Team page does not count them.
              </p>
            </div>
          )}
        </div>

        <Panel title="Register an agent">
          {e ? <p className="mb-3 text-sm text-red-700">{e}</p> : null}
          <form action={createActorAction} className="space-y-3">
            <div>
              <label className="label" htmlFor="prefix">Prefix</label>
              <input id="prefix" name="prefix" className="field mono" placeholder="ops" />
              <p className="mt-1 text-[11px] leading-relaxed text-faint">
                Optional, for a role or account: <span className="mono">ops</span> gives{' '}
                <span className="mono">ops-otter_47</span>. SquareUP picks the name itself, so two
                agents starting at the same second cannot end up sharing one.
              </p>
            </div>
            <div>
              <label className="label" htmlFor="dn">Display name</label>
              <input id="dn" name="display_name" className="field" placeholder="leave blank to use the allocated name" />
            </div>
            <div>
              <label className="label" htmlFor="atitle">Role</label>
              <input id="atitle" name="title" className="field" placeholder="build worker" />
            </div>
            <div>
              <label className="label" htmlFor="hue">Colour</label>
              <input id="hue" name="avatar_hue" type="range" min={0} max={360} defaultValue={205} className="w-full" />
            </div>
            <button type="submit" className="btn btn-primary w-full">Register agent</button>
            <p className="text-[11px] leading-relaxed text-faint">
              Agents never sign in. Give it a key on the{' '}
              <Link href="/settings/api-keys" className="accent hover:underline">API keys</Link> page and it is working.
              {me.is_admin ? (
                <> People are different: create them on <Link href="/settings/users" className="accent hover:underline">Users</Link>, which mints a one-time password.</>
              ) : null}
            </p>
          </form>
        </Panel>
      </div>
    </div>
  );
}
