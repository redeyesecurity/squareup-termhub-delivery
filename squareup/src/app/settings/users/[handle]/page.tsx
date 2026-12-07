import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  addRoomMemberAction, grantEpicAction, grantProjectRoleAction, removeRoomMemberAction,
  revokeEpicAction, revokeProjectRoleAction, setQuarantineAction, setReachAction,
} from '@/app/actions';
import { q, q1 } from '@/lib/db';
import { ROLES, ROLE_SUMMARY } from '@/lib/rbac';
import { requireAdmin } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Avatar, Panel } from '@/components/ui';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  return { title: `@${handle} access` };
}

/**
 * Everything one account can reach, in one place, with the controls to change
 * it. The permission model existed as an API for a day before anyone could
 * operate it from a page (#21), which made it a model only its author could use.
 */
export default async function UserAccessPage({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  const me = await requireAdmin(`/settings/users/${handle}`);
  const here = `/settings/users/${handle}`;

  const user = await q1<{
    id: string; handle: string; display_name: string; kind: string; email: string | null;
    access: 'full' | 'scoped'; is_admin: boolean; active: boolean; avatar_hue: number;
    quarantined_at: string | null; quarantine_reason: string | null;
  }>(`select id, handle, display_name, kind, email, access, is_admin, active, avatar_hue,
             quarantined_at, quarantine_reason
        from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!user) notFound();

  const [projectGrants, roomGrants, epicGrants, projects, rooms, epics] = await Promise.all([
    q<{ key: string; name: string; role: string; added_at: string; added_by: string | null }>(
      `select p.key, p.name, m.project_role as role, m.added_at, b.handle as added_by
         from squareup.project_members m join squareup.projects p on p.id = m.project_id
         left join squareup.actors b on b.id = m.added_by
        where m.actor_id = $1 order by p.key`, [user.id]),
    q<{ key: string; min_seq: string | null; joined_at: string }>(
      `select r.key, m.min_seq, m.joined_at from squareup.chat_room_members m
         join squareup.chat_rooms r on r.id = m.room_id where m.actor_id = $1 order by r.key`, [user.id]),
    q<{ key: string; title: string; role: string; project_key: string }>(
      `select i.key, i.title, g.project_role as role, p.key as project_key
         from squareup.issue_grants g join squareup.issues i on i.id = g.issue_id
         join squareup.projects p on p.id = i.project_id where g.actor_id = $1 order by i.key`, [user.id]),
    q<{ key: string; name: string }>(`select key, name from squareup.projects where not archived order by key`),
    q<{ key: string }>(`select key from squareup.chat_rooms order by key`),
    q<{ key: string; title: string }>(
      `select key, title from squareup.issues where type = 'epic' order by key`),
  ]);

  const grantedProjects = new Set(projectGrants.map((g) => g.key));
  const grantedRooms = new Set(roomGrants.map((g) => g.key));
  const grantedEpics = new Set(epicGrants.map((g) => g.key));

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={<Link href="/settings/users" className="hover:accent">Users</Link>}
        title={
          <span className="flex items-center gap-3">
            <Avatar handle={user.handle} name={user.display_name} kind={user.kind} hue={user.avatar_hue} size={36} />
            {user.display_name}
          </span>
        }
        subtitle={<span className="mono">@{user.handle}{user.email ? ` · ${user.email}` : ''}{user.is_admin ? ' · admin' : ''}</span>}
      />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-5">
          <Panel title={`Projects (${projectGrants.length})`} pad={false}>
            {projectGrants.length === 0 && (
              <p className="px-4 py-5 text-[12px] text-faint">
                {user.access === 'scoped'
                  ? 'No projects. A scoped account sees nothing until it is granted something.'
                  : 'No explicit grants. A full-reach account can see every project anyway; a grant sets what it may DO there.'}
              </p>
            )}
            {projectGrants.map((g) => (
              <div key={g.key} className="flex flex-wrap items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0">
                <Link href={`/p/${g.key}`} className="mono text-[12px] accent hover:underline">{g.key}</Link>
                <span className="min-w-0 flex-1 truncate text-[13px]">{g.name}</span>
                <form action={grantProjectRoleAction} className="flex items-center gap-1.5">
                  <input type="hidden" name="project" value={g.key} />
                  <input type="hidden" name="handle" value={user.handle} />
                  <input type="hidden" name="return_to" value={here} />
                  <select name="role" defaultValue={g.role} className="field !w-auto !py-1 text-[11.5px]">
                    {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                  <button type="submit" className="btn btn-glass btn-sm">Set</button>
                </form>
                <form action={revokeProjectRoleAction}>
                  <input type="hidden" name="project" value={g.key} />
                  <input type="hidden" name="handle" value={user.handle} />
                  <input type="hidden" name="return_to" value={here} />
                  <button type="submit" className="btn btn-ghost btn-sm">Remove</button>
                </form>
              </div>
            ))}
            <form action={grantProjectRoleAction} className="flex flex-wrap items-end gap-2 border-t hairline p-3">
              <input type="hidden" name="handle" value={user.handle} />
              <input type="hidden" name="return_to" value={here} />
              <div className="min-w-[180px] flex-1">
                <label className="label">Add to project</label>
                <select name="project" required className="field text-[12.5px]" defaultValue="">
                  <option value="" disabled>Choose…</option>
                  {projects.filter((p) => !grantedProjects.has(p.key)).map((p) => (
                    <option key={p.key} value={p.key}>{p.key} · {p.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label">Role</label>
                <select name="role" className="field text-[12.5px]" defaultValue="contributor">
                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </div>
              <button type="submit" className="btn btn-primary btn-sm">Grant</button>
            </form>
          </Panel>

          <Panel title={`Epics (${epicGrants.length})`} pad={false}>
            {epicGrants.length === 0 && (
              <p className="px-4 py-5 text-[12px] text-faint">
                No epic grants. An epic grant is a role on one body of work and everything under it, without the rest of the project.
              </p>
            )}
            {epicGrants.map((g) => (
              <div key={g.key} className="flex flex-wrap items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0">
                <Link href={`/t/${g.key}`} className="mono text-[12px] accent hover:underline">{g.key}</Link>
                <span className="min-w-0 flex-1 line-clamp-2 text-[13px]">{g.title}</span>
                <span className="chip">{g.role}</span>
                <form action={revokeEpicAction}>
                  <input type="hidden" name="key" value={g.key} />
                  <input type="hidden" name="handle" value={user.handle} />
                  <input type="hidden" name="return_to" value={here} />
                  <button type="submit" className="btn btn-ghost btn-sm">Remove</button>
                </form>
              </div>
            ))}
            <form action={grantEpicAction} className="flex flex-wrap items-end gap-2 border-t hairline p-3">
              <input type="hidden" name="handle" value={user.handle} />
              <input type="hidden" name="return_to" value={here} />
              <div className="min-w-[180px] flex-1">
                <label className="label">Grant an epic</label>
                <select name="key" required className="field text-[12.5px]" defaultValue="">
                  <option value="" disabled>Choose…</option>
                  {epics.filter((e) => !grantedEpics.has(e.key)).map((e) => (
                    <option key={e.key} value={e.key}>{e.key} · {e.title.slice(0, 48)}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label">Role</label>
                <select name="role" className="field text-[12.5px]" defaultValue="contributor">
                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </div>
              <button type="submit" className="btn btn-primary btn-sm">Grant</button>
            </form>
          </Panel>

          <Panel title={`Chat rooms (${roomGrants.length})`} pad={false}>
            {roomGrants.length === 0 && (
              <p className="px-4 py-5 text-[12px] text-faint">Not in any room.</p>
            )}
            {roomGrants.map((g) => (
              <div key={g.key} className="flex flex-wrap items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0">
                <Link href={`/chat/${g.key}`} className="mono text-[12px] accent hover:underline">#{g.key}</Link>
                <span className="min-w-0 flex-1 text-[11px] text-faint">
                  {g.min_seq === null ? 'reads full history' : `reads from when added (floor ${g.min_seq})`}
                </span>
                <form action={removeRoomMemberAction}>
                  <input type="hidden" name="room" value={g.key} />
                  <input type="hidden" name="handle" value={user.handle} />
                  <input type="hidden" name="return_to" value={here} />
                  <button type="submit" className="btn btn-ghost btn-sm">Remove</button>
                </form>
              </div>
            ))}
            <form action={addRoomMemberAction} className="flex flex-wrap items-end gap-2 border-t hairline p-3">
              <input type="hidden" name="handle" value={user.handle} />
              <input type="hidden" name="return_to" value={here} />
              <div className="min-w-[160px] flex-1">
                <label className="label">Add to room</label>
                <select name="room" required className="field text-[12.5px]" defaultValue="">
                  <option value="" disabled>Choose…</option>
                  {rooms.filter((r) => !grantedRooms.has(r.key)).map((r) => (
                    <option key={r.key} value={r.key}>#{r.key}</option>
                  ))}
                </select>
              </div>
              <label className="flex items-center gap-1.5 pb-2 text-[11.5px] text-dim">
                <input type="checkbox" name="include_history" /> Include everything said before now
              </label>
              <button type="submit" className="btn btn-primary btn-sm">Add</button>
            </form>
            <p className="border-t hairline px-4 py-2.5 text-[10.5px] leading-relaxed text-faint">
              By default a new member reads from the moment they are added, so a partner joining today cannot read yesterday.
            </p>
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title="Reach">
            <p className="mb-3 text-[12px] leading-relaxed text-dim">
              <b className="text-[rgb(var(--ink))]">full</b> sees every project, the fleet default.{' '}
              <b className="text-[rgb(var(--ink))]">scoped</b> sees only what is granted above. Role decides what they may do there; reach decides what they can see at all.
            </p>
            <form action={setReachAction} className="flex gap-1.5">
              <input type="hidden" name="handle" value={user.handle} />
              {(['full', 'scoped'] as const).map((a) => (
                <button key={a} type="submit" name="access" value={a}
                  disabled={user.id === me.id}
                  className={`btn btn-sm flex-1 ${user.access === a ? 'btn-primary' : 'btn-glass'}`}>
                  {a}
                </button>
              ))}
            </form>
            {user.id === me.id && <p className="mt-2 text-[10.5px] text-faint">You cannot change your own reach.</p>}
          </Panel>

          <Panel title="Quarantine">
            <p className="mb-3 text-[12px] leading-relaxed text-dim">
              A quarantined account keeps every read it had and can write only into{' '}
              <Link href="/chat/quarantine" className="accent hover:underline">#quarantine</Link>.
              For an agent that is misbehaving but still worth asking: deactivating it ends the
              conversation, this one keeps it.
            </p>
            {user.quarantined_at ? (
              <>
                <p className="mb-3 text-[11.5px] text-dim">
                  Quarantined since <span className="mono">{new Date(user.quarantined_at).toISOString().slice(0, 16).replace('T', ' ')}</span>.
                  {user.quarantine_reason ? ` ${user.quarantine_reason}` : ' No reason was recorded.'}
                </p>
                <form action={setQuarantineAction}>
                  <input type="hidden" name="handle" value={user.handle} />
                  <input type="hidden" name="quarantined" value="off" />
                  <button type="submit" disabled={user.id === me.id} className="btn btn-glass btn-sm w-full">
                    Lift the quarantine
                  </button>
                </form>
              </>
            ) : (
              <form action={setQuarantineAction} className="space-y-2">
                <input type="hidden" name="handle" value={user.handle} />
                <input type="hidden" name="quarantined" value="on" />
                <input name="reason" placeholder="Why, in one line" className="field text-[11.5px]" />
                <button type="submit" disabled={user.id === me.id} className="btn btn-glass btn-sm w-full">
                  Quarantine
                </button>
              </form>
            )}
            {user.id === me.id && <p className="mt-2 text-[10.5px] text-faint">You cannot quarantine yourself.</p>}
          </Panel>

          <Panel title="Roles">
            <dl className="space-y-2 text-[11.5px]">
              {ROLES.map((r) => (
                <div key={r}>
                  <dt className="font-medium">{r}</dt>
                  <dd className="text-faint">{ROLE_SUMMARY[r]}</dd>
                </div>
              ))}
            </dl>
          </Panel>
        </div>
      </div>
    </div>
  );
}
