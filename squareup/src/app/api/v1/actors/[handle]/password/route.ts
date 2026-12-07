import { fail, guard, isResponse, json } from '@/lib/api';
import { generatePassword, hashPassword } from '@/lib/auth';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Admin resets a human's password. The plaintext comes back exactly once and is
 * never stored; the account is forced to replace it at next sign-in. There is no
 * self-registration in SquareUP, so this and the Users page are the only ways an
 * account gets a password.
 */
export async function POST(req: Request, { params }: { params: Promise<{ handle: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Resetting a password needs an admin actor.');

  const { handle } = await params;
  const target = await q1<{ id: string; kind: string }>(
    `select id, kind from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target) return fail(404, 'actor_not_found', `No actor ${handle}`);
  if (target.kind !== 'human') return fail(400, 'not_a_human', 'Agents do not have passwords. Mint them an API key instead.');

  const password = generatePassword();
  await q(
    `update squareup.actors
        set password_hash = $2, must_change_password = true, password_set_at = now()
      where id = $1`, [target.id, hashPassword(password)]);
  await q(`delete from squareup.login_attempts where lower(identifier) = lower($1)`, [handle]).catch(() => {});
  await logEvent({ actor_id: ctx.actor.id, kind: 'actor.password_reset', to_value: handle });

  return json({
    handle,
    password,
    must_change_password: true,
    warning: 'Shown once. SquareUP stores only a hash and cannot show it again.',
  });
}
