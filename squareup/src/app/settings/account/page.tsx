import Link from 'next/link';
import { changeOwnPasswordAction } from '@/app/actions';
import { q1 } from '@/lib/db';
import { requireActor } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Avatar, Panel, timeAgo } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Account' };

const ERRORS: Record<string, string> = {
  too_short: 'Use at least 12 characters.',
  mismatch: 'The two new passwords do not match.',
  wrong_current: 'That is not your current password.',
};

export default async function AccountPage({
  searchParams,
}: { searchParams: Promise<{ e?: string; ok?: string }> }) {
  const actor = await requireActor('/settings/account');
  const { e, ok } = await searchParams;
  const detail = await q1<{ password_set_at: string | null; created_at: string; created_by_handle: string | null }>(
    `select a.password_set_at, a.created_at, c.handle as created_by_handle
       from squareup.actors a left join squareup.actors c on c.id = a.created_by where a.id = $1`,
    [actor.id]);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Your account"
        title={actor.display_name}
        subtitle={<span className="mono">@{actor.handle}{actor.is_admin ? ' · admin' : ''}</span>}
      />

      {actor.must_change_password && (
        <p className="mb-5 rounded-xl px-4 py-3 text-[13px]"
          style={{ background: 'rgb(var(--tone-warn) / 0.12)', border: '1px solid rgb(var(--tone-warn) / 0.4)', color: 'rgb(var(--tone-warn-ink))' }}>
          You are signed in with a one-time password. Set your own before you carry on; the rest of SquareUP is closed until you do.
        </p>
      )}
      {ok && (
        <p className="mb-5 rounded-xl px-4 py-3 text-[13px]"
          style={{ background: 'rgb(var(--tone-good) / 0.12)', border: '1px solid rgb(var(--tone-good) / 0.4)', color: 'rgb(var(--tone-good-ink))' }}>
          Password changed.
        </p>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Panel title="Change password">
          <form action={changeOwnPasswordAction} className="max-w-md space-y-3">
            <div>
              <label className="label" htmlFor="cur">Current password</label>
              <input id="cur" name="current_password" type="password" required autoComplete="current-password" className="field" />
            </div>
            <div>
              <label className="label" htmlFor="np">New password</label>
              <input id="np" name="new_password" type="password" required minLength={12} autoComplete="new-password" className="field" />
              <p className="mt-1 text-[11px] text-faint">At least 12 characters. Length beats punctuation.</p>
            </div>
            <div>
              <label className="label" htmlFor="cp">Confirm new password</label>
              <input id="cp" name="confirm_password" type="password" required minLength={12} autoComplete="new-password" className="field" />
            </div>
            {e && (
              <p className="rounded-lg px-3 py-2 text-xs"
                style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
                {ERRORS[e] ?? 'That did not work.'}
              </p>
            )}
            <button type="submit" className="btn btn-primary">Change password</button>
          </form>
        </Panel>

        <div className="space-y-4">
          <Panel title="Details">
            <div className="mb-3 flex items-center gap-2.5">
              <Avatar handle={actor.handle} name={actor.display_name} kind={actor.kind} hue={actor.avatar_hue} size={38} />
              <div className="min-w-0">
                <p className="truncate text-[13.5px] font-medium">{actor.display_name}</p>
                <p className="mono truncate text-[11px] text-faint">{actor.email ?? 'no email'}</p>
              </div>
            </div>
            <dl className="space-y-2 text-[12px]">
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Account created</dt>
                <dd>{detail ? new Date(detail.created_at).toLocaleDateString() : ''}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Created by</dt>
                <dd>{detail?.created_by_handle ? `@${detail.created_by_handle}` : 'bootstrap'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-faint">Password set</dt>
                <dd>{detail?.password_set_at ? timeAgo(detail.password_set_at) : 'never'}</dd>
              </div>
            </dl>
          </Panel>
          {actor.is_admin && (
            <Panel title="Admin">
              <Link href="/settings/users" className="btn btn-glass w-full">Manage users</Link>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
