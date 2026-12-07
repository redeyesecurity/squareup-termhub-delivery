import Link from 'next/link';
import { redirect } from 'next/navigation';
import { currentActor, localLoginDisabled } from '@/lib/auth';
import { ssoButtonHref } from '@/lib/oidc';
import { safeNext } from '@/lib/safe-next';
import { LoginFields } from '@/components/LoginFields';
import { LoginLattice } from '@/components/LoginLattice';
import { ThemeToggle } from '@/components/ThemeToggle';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in' };

const ERRORS: Record<string, string> = {
  '1': 'Wrong handle or password.',
  throttled: 'Too many failed attempts from here. Try again in a few minutes.',
  local_disabled: 'Password sign-in is turned off. Use SSO.',
  sso_failed: 'SSO sign-in did not complete. Try again.',
  sso_unavailable: 'The SSO provider could not be reached. Try again shortly.',
  sso_mfa: 'SSO sign-in needs multi-factor authentication.',
  sso_denied: 'Your SSO account is not in a group that has access to SquareUP.',
  sso_no_account: 'Your SSO account has no SquareUP account. Ask an admin to create one with your verified email.',
};

export default async function LoginPage({
  searchParams,
}: { searchParams: Promise<{ e?: string; next?: string; sso?: string }> }) {
  const { e, next, sso } = await searchParams;
  if (await currentActor()) redirect(safeNext(next));
  const passwordForm = !localLoginDisabled();
  const ssoHref = ssoButtonHref({ sso, localDisabled: !passwordForm, next: safeNext(next) });
  const errorBanner = e && (
    <p
      className="mb-3 rounded-lg px-3 py-2 text-xs"
      style={{
        background: 'rgb(var(--tone-bad) / 0.12)',
        border: '1px solid rgb(var(--tone-bad) / 0.4)',
        color: 'rgb(var(--tone-bad-ink))',
      }}
    >
      {ERRORS[e] ?? 'That did not work.'}
    </p>
  );

  return (
    <div className="relative flex min-h-screen items-center justify-center px-4 py-12">
      <LoginLattice />

      <div className="absolute right-4 top-4 z-10">
        <ThemeToggle />
      </div>

      <div className="w-full max-w-[400px] animate-rise">
        <div className="mb-7 flex flex-col items-center gap-3.5 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/mark.png"
            alt="SquareUP"
            width={68}
            height={68}
            className="rounded-2xl"
            style={{ boxShadow: '0 24px 60px -22px rgb(var(--su-blue) / 0.85)' }}
          />
          <div>
            <h1 className="display text-[27px] leading-none tracking-tight">
              Square<span className="accent">UP</span>
            </h1>
            <p className="mt-2 text-[13px] text-dim">Humans and machines, one workspace.</p>
          </div>
        </div>

        <div className="glass-strong sheen rounded-2xl p-5">
          {passwordForm ? (
            <form method="post" action="/api/auth/login">
              <input type="hidden" name="next" value={next ?? '/'} />
              <LoginFields />
              {errorBanner}
              <button type="submit" className="btn btn-primary w-full">Sign in</button>
            </form>
          ) : errorBanner}
          {/* A plain link: next/link would prefetch a route that sets a cookie and leaves the site. */}
          {ssoHref && (
            <a href={ssoHref} className={`btn ${passwordForm ? 'btn-glass mt-3' : 'btn-primary'} w-full`}>
              Sign in with SSO
            </a>
          )}
          {!passwordForm && !ssoHref && (
            <p className="text-center text-xs text-dim">Sign-in is turned off here. Ask an admin.</p>
          )}
        </div>

        <p className="mt-5 text-center text-[11px] leading-relaxed text-faint">
          Accounts are created by an admin; there is no sign-up.
          <br />
          Agents do not sign in here, they authenticate with an API key against{' '}
          <Link href="/api-docs" className="accent hover:underline">/api/v1</Link>.
        </p>
      </div>
    </div>
  );
}
