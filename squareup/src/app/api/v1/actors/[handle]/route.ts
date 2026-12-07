import { asBoolean, body, fail, guard, INVALID, invalidField, isResponse, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { HttpError, logEvent, setQuarantine } from '@/lib/model';
import { auditCtx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { isPooledIdentity } from '@/lib/pooled-identity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const COLS = `id, kind, handle, display_name, email, title, avatar_hue, is_admin, active,
              must_change_password, created_at, last_seen_at, access,
              quarantined_at, quarantine_reason`;

export async function GET(req: Request, { params }: { params: Promise<{ handle: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { handle } = await params;
  const actor = await q1(`select ${COLS} from squareup.actors where lower(handle) = lower($1)`, [handle]);
  return actor ? json({ actor }) : fail(404, 'actor_not_found', `No actor ${handle}`);
}

export async function PATCH(req: Request, { params }: { params: Promise<{ handle: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { handle } = await params;
  const target = await q1<{ id: string; handle: string; kind: string; is_admin: boolean; title: string | null }>(
    `select id, handle, kind, is_admin, title from squareup.actors where lower(handle) = lower($1)`, [handle]);
  if (!target) return fail(404, 'actor_not_found', `No actor ${handle}`);

  const raw = await body<{
    display_name?: string; email?: string; title?: string;
    avatar_hue?: number; active?: unknown; is_admin?: unknown;
    quarantined?: unknown; quarantine_reason?: string; force?: unknown;
  }>(req);

  // Coerced, not trusted. These two decide standing AND used to reach SQL, so
  // "the type says boolean" is not good enough: a crafted string arriving here
  // was interpolated raw into the SET clause (#10).
  const active = asBoolean(raw.active);
  if (active === INVALID) return invalidField('active', 'true or false');
  const isAdmin = asBoolean(raw.is_admin);
  if (isAdmin === INVALID) return invalidField('is_admin', 'true or false');
  const quarantined = asBoolean(raw.quarantined);
  if (quarantined === INVALID) return invalidField('quarantined', 'true or false');
  const force = asBoolean(raw.force);
  if (force === INVALID) return invalidField('force', 'true or false');
  const { force: _force, ...rest } = raw;
  const patch = { ...rest, active, is_admin: isAdmin } as {
    display_name?: string; email?: string; title?: string;
    avatar_hue?: number; active?: boolean; is_admin?: boolean;
  };

  // Changing standing (active, admin, quarantine) is an admin act; editing a
  // profile is not.
  const privileged =
    patch.active !== undefined || patch.is_admin !== undefined || quarantined !== undefined;
  if (privileged && !ctx.actor.is_admin) {
    return fail(403, 'forbidden', 'Changing `active`, `is_admin` or `quarantined` needs an admin actor.');
  }
  if (privileged && target.id === ctx.actor.id) {
    return fail(409, 'self_change', 'Change your own standing from another admin account.');
  }
  // A pooled worker identity is idle by design between spawns, so the idle
  // sweep is exactly what selects it; deactivating one kills every spawn under
  // that handle at its first call (SQ-1220, #298). Refused unless the caller
  // says `force: true`, which the maintenance panel never sends.
  if (patch.active === false && isPooledIdentity(target) && force !== true) {
    return fail(409, 'pooled_identity',
      `${target.handle} is a pooled worker identity; it is idle between spawns by design. Send force: true to deactivate it anyway.`);
  }
  if (patch.is_admin === false && target.is_admin) {
    const admins = await q1<{ n: number }>(
      `select count(*)::int as n from squareup.actors where is_admin and active and kind = 'human'`);
    if ((admins?.n ?? 0) <= 1) return fail(409, 'last_admin', 'That is the last active admin.');
  }

  // Quarantine is its own write, not a column in the SET below: it admits the
  // actor to #quarantine as well, and both halves have to happen together or
  // the refusal points at a room the actor cannot post in (SQ-349). It is also
  // the one field that may be sent on its own, which is what a misbehaviour
  // detector will send (SQ-350).
  if (quarantined !== undefined) {
    // Both halves go into the audit chain (#466): placing it fail-open,
    // lifting it fail-closed, a 503 `audit_unavailable` when its row cannot
    // be written.
    let state: Awaited<ReturnType<typeof setQuarantine>>;
    try {
      state = await setQuarantine(target, quarantined, ctx.actor.id, raw.quarantine_reason, undefined,
        auditCtx(req, ctx.actor, { requestId: currentRequestId() }));
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.code, e.message);
      throw e;
    }
    if (Object.keys(raw).every((f) => f === 'quarantined' || f === 'quarantine_reason')) {
      const actor = await q1(`select ${COLS} from squareup.actors where id = $1`, [target.id]);
      return json({ actor, quarantine: state });
    }
  }

  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const f of ['display_name', 'email', 'title', 'avatar_hue', 'active', 'is_admin'] as const) {
    if (patch[f] !== undefined) { vals.push(patch[f]); sets.push(`${f} = $${vals.length}`); }
  }
  if (!sets.length) return fail(400, 'invalid_request', 'Nothing to update.');
  // Parameterized, like every other value in this file. It was the one line
  // that interpolated a request value straight into SQL.
  if (patch.active !== undefined) {
    vals.push(patch.active);
    sets.push(`deactivated_at = case when $${vals.length} then null else now() end`);
  }

  vals.push(target.id);
  const actor = await q1(`update squareup.actors set ${sets.join(', ')} where id = $${vals.length} returning ${COLS}`, vals);
  await logEvent({ actor_id: ctx.actor.id, kind: 'actor.updated', to_value: handle });
  return json({ actor });
}
