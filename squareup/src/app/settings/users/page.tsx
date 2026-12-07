import Link from 'next/link';
import { createUserAction, resetPasswordAction, updateUserAction } from '@/app/actions';
import { q } from '@/lib/db';
import { requireAdmin } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { CopyOnce } from '@/components/CopyOnce';
import { Avatar, Panel, timeAgo } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Users' };

const ERRORS: Record<string, string> = {
  handle_taken: 'That handle is already registered.',
  self_deactivate: 'You cannot deactivate your own account.',
  self_admin: 'You cannot change your own admin flag.',
  last_admin: 'That is the last active admin. Promote someone else first.',
};

interface Row {
  id: string; handle: string; display_name: string; email: string | null; title: string | null;
  avatar_hue: number; is_admin: boolean; active: boolean; must_change_password: boolean; access: string;
  quarantined_at: string | null;
  created_at: string; last_seen_at: string | null; password_hash_set: boolean; created_by_handle: string | null;
}

export default async function UsersPage({
  searchParams,
}: { searchParams: Promise<{ new?: string; pw?: string; e?: string }> }) {
  const me = await requireAdmin('/settings/users');
  const { new: freshHandle, pw, e } = await searchParams;

  const users = await q<Row>(
    `select a.id, a.handle, a.display_name, a.email, a.title, a.avatar_hue, a.is_admin, a.active,
            a.must_change_password, a.created_at, a.last_seen_at, a.access, a.quarantined_at,
            (a.password_hash is not null) as password_hash_set,
            c.handle as created_by_handle
       from squareup.actors a
       left join squareup.actors c on c.id = a.created_by
      where a.kind = 'human'
      order by a.active desc, lower(a.handle)`);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Admin"
        title="Users"
        subtitle="There is no self-registration. You create the account, SquareUP mints a one-time password, and they replace it on first sign-in."
        actions={<Link href="/people" className="btn btn-glass">People and agents</Link>}
      />

      {e && (
        <p className="mb-4 rounded-lg px-3 py-2 text-xs"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {ERRORS[e] ?? 'That did not work.'}
        </p>
      )}

      {freshHandle && pw && (
        <div className="mb-5">
          <CopyOnce value={pw} label={`One-time password for @${freshHandle}`}
            note="Hand this to them over a channel you trust. SquareUP stores only a hash and will not show it again; if it is lost, reset the account below. They are forced to change it at first sign-in." />
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_330px]">
        <Panel title={`Accounts (${users.length})`} pad={false}>
          {users.map((u) => (
            <div key={u.id} className={`flex flex-wrap items-center gap-2.5 border-b hairline px-4 py-3 last:border-b-0 ${u.active ? '' : 'opacity-50'}`}>
              <Avatar handle={u.handle} name={u.display_name} kind="human" hue={u.avatar_hue} size={30} />
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1.5 text-[13.5px] font-medium">
                  {u.display_name}
                  {u.is_admin && <span className="chip" style={{ fontSize: '0.5625rem' }}>admin</span>}
                  {u.access === 'scoped' && (
                    <span className="chip" title="Sees only what it has been granted" style={{ fontSize: '0.5625rem' }}>scoped</span>
                  )}
                  {u.quarantined_at && (
                    <span className="chip" title="Reads everything, writes only into #quarantine"
                      style={{ background: 'rgb(var(--tone-warn) / 0.14)', borderColor: 'rgb(var(--tone-warn) / 0.4)', color: 'rgb(var(--tone-warn-ink))', fontSize: '0.5625rem' }}>
                      quarantined
                    </span>
                  )}
                  {u.id === me.id && <span className="chip" style={{ fontSize: '0.5625rem' }}>you</span>}
                  {!u.active && <span className="chip" style={{ fontSize: '0.5625rem' }}>deactivated</span>}
                  {u.must_change_password && (
                    <span className="chip" style={{ background: 'rgb(var(--tone-warn) / 0.14)', borderColor: 'rgb(var(--tone-warn) / 0.4)', color: 'rgb(var(--tone-warn-ink))', fontSize: '0.5625rem' }}>
                      one-time password
                    </span>
                  )}
                </p>
                <p className="mono truncate text-[11px] text-faint">
                  @{u.handle}{u.email ? ` · ${u.email}` : ''}
                  {u.last_seen_at ? ` · seen ${timeAgo(u.last_seen_at)}` : ' · never signed in'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Link href={`/settings/users/${u.handle}`} className="btn btn-primary btn-sm">Access</Link>
                <form action={resetPasswordAction}>
                  <input type="hidden" name="handle" value={u.handle} />
                  <button type="submit" className="btn btn-glass btn-sm">Reset password</button>
                </form>
                {u.id !== me.id && (
                  <>
                    <form action={updateUserAction}>
                      <input type="hidden" name="handle" value={u.handle} />
                      <input type="hidden" name="op" value="toggle_admin" />
                      <button type="submit" className="btn btn-ghost btn-sm">{u.is_admin ? 'Demote' : 'Make admin'}</button>
                    </form>
                    <form action={updateUserAction}>
                      <input type="hidden" name="handle" value={u.handle} />
                      <input type="hidden" name="op" value={u.active ? 'deactivate' : 'activate'} />
                      <button type="submit" className="btn btn-ghost btn-sm">{u.active ? 'Deactivate' : 'Reactivate'}</button>
                    </form>
                  </>
                )}
              </div>
            </div>
          ))}
        </Panel>

        <div className="space-y-4">
          <Panel title="New user">
            <form action={createUserAction} className="space-y-3">
              <div>
                <label className="label" htmlFor="uhandle">Handle</label>
                <input id="uhandle" name="handle" required pattern="[a-zA-Z0-9_.\-]{2,40}" className="field mono" placeholder="wayne" />
                <p className="mt-1 text-[11px] text-faint">What they sign in with, and how they appear on claims and in chat.</p>
              </div>
              <div>
                <label className="label" htmlFor="udn">Display name</label>
                <input id="udn" name="display_name" className="field" placeholder="Wayne" />
              </div>
              <div>
                <label className="label" htmlFor="uemail">Email</label>
                <input id="uemail" name="email" type="email" className="field" placeholder="wayne@example.com" />
                <p className="mt-1 text-[11px] text-faint">Optional. They can sign in with the handle or the email.</p>
              </div>
              <div>
                <label className="label" htmlFor="utitle">Role</label>
                <input id="utitle" name="title" className="field" placeholder="Field engineer" />
              </div>
              <div>
                <label className="label" htmlFor="uhue">Colour</label>
                <input id="uhue" name="avatar_hue" type="range" min={0} max={360} defaultValue={205} className="w-full" />
              </div>
              <label className="flex items-center gap-2 text-[12.5px]">
                <input type="checkbox" name="is_admin" /> Admin (can manage users and keys)
              </label>
              <button type="submit" className="btn btn-primary w-full">Create user</button>
              <p className="text-[11px] leading-relaxed text-faint">
                SquareUP mints a one-time password and shows it once. Nothing is emailed: hand it over however you like.
              </p>
            </form>
          </Panel>

          <Panel title="Agents">
            <p className="text-[12px] leading-relaxed text-dim">
              Agents are not users. They never sign in, they carry an API key. Register one on{' '}
              <Link href="/people" className="accent hover:underline">People and agents</Link>, then mint it a key on{' '}
              <Link href="/settings/api-keys" className="accent hover:underline">API keys</Link>.
            </p>
          </Panel>
        </div>
      </div>
    </div>
  );
}
