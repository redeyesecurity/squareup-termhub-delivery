import { body, fail, guard, isResponse, json } from '@/lib/api';
import { mintApiKey } from '@/lib/auth';
import { keyTarget } from '@/lib/agents';
import { q, q1 } from '@/lib/db';
import { HttpError, logEvent } from '@/lib/model';
import { auditCtx, auditedTx } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SCOPES = ['read', 'write', 'admin'];

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const mine = !ctx.actor.is_admin;
  const keys = await q(
    `select k.id, k.name, k.prefix, k.scopes, k.created_at, k.last_used_at, k.expires_at, k.revoked_at,
            a.handle, a.display_name, a.kind
       from squareup.api_keys k join squareup.actors a on a.id = k.actor_id
      ${mine ? 'where k.actor_id = $1' : ''}
      order by k.revoked_at nulls first, k.created_at desc`,
    mine ? [ctx.actor.id] : []);
  return json({ keys });
}

/**
 * The plaintext key is returned exactly once and never stored: only a sha256
 * hash and a display prefix live in the table.
 */
export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;

  /*
   * A key may not mint a key.
   *
   * Self-minting is not privilege escalation on its own: the caller already had
   * a working key. The problem is PERSISTENCE. A leaked key can mint a second
   * one before anybody notices, and revoking the leaked key then ends nothing,
   * because the holder has a different id, a different hash and a clean
   * provenance. Revocation is the entire incident response for a credential,
   * and allowing this quietly removes it.
   *
   * So minting is a session act (a human, who had to know a password) or it does
   * not happen. That also makes `created_by` meaningful by construction rather
   * than by everyone remembering to be careful.
   */
  if (ctx.via === 'api_key') {
    return fail(403, 'keys_cannot_mint_keys',
      'An API key cannot mint another API key: if this one leaked, revoking it has to be the end of it. Ask an admin to issue the key from a signed-in session.');
  }

  const input = await body<{ name?: string; actor?: string; scopes?: string[]; expires_in_days?: number }>(req);
  if (!input.name) return fail(400, 'invalid_request', '`name` is required.');

  // Yourself, anyone if admin, or an agent you registered (#40).
  const target = await keyTarget(ctx.actor, input.actor);
  if ('error' in target) return fail(target.error === 'forbidden' ? 403 : 404, target.error, target.message);
  const actorId = target.id;

  // A key NAMED after a different actor is the mistake this endpoint sees most.
  // `name` is a label and `actor` is the binding, and typing the bot's handle
  // into the label is the natural thing to do: it produced a live key called
  // `derby_70` that authenticated as the human who made it, so the bot's /me
  // returned a person (#41). #40 fixed who you MAY bind to; this catches
  // meaning to bind and not having done it.
  const named = await q1<{ handle: string }>(
    `select handle from squareup.actors where lower(handle) = lower($1)`, [input.name.trim()]);
  if (named && named.handle.toLowerCase() !== target.handle.toLowerCase()) {
    return fail(400, 'name_actor_mismatch',
      `This key is named "${input.name.trim()}" but would act as "${target.handle}". ` +
      `Set \`actor\` to "${named.handle}" to bind it there, or rename the key.`);
  }

  const scopes = (input.scopes?.length ? input.scopes : ['read', 'write']).filter((s) => SCOPES.includes(s));
  if (scopes.includes('admin') && !ctx.actor.is_admin) return fail(403, 'forbidden', 'Only an admin can grant the admin scope.');

  const { plaintext, prefix, hash } = mintApiKey();
  // Fail-closed (#466): the key and its `apikey.mint` row commit together or
  // not at all. A credential that exists with no record of who minted it is
  // exactly what the trail is for, so an audit outage refuses the mint (503
  // `audit_unavailable`) rather than issue one unrecorded.
  let row: { id: string };
  try {
    row = await auditedTx(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), async (c) => {
      const inserted = (await c.q1(
        `insert into squareup.api_keys (actor_id, name, prefix, key_hash, scopes, created_by, expires_at)
         values ($1,$2,$3,$4,$5,$6, case when $7::int is null then null else now() + ($7::int * interval '1 day') end)
         returning id, name, prefix, scopes, created_at, expires_at`,
        [actorId, input.name, prefix, hash, scopes, ctx.actor.id, input.expires_in_days ?? null])) as { id: string };
      return {
        value: inserted,
        audit: {
          action: 'apikey.mint', objectType: 'api_key', objectId: String(inserted.id),
          detail: { name: input.name, actor: target.handle, scopes },
        },
      };
    });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
  await logEvent({ actor_id: ctx.actor.id, kind: 'api_key.created', to_value: input.name });

  return json({ key: row, plaintext, warning: 'Copy this now. SquareUP stores only a hash and cannot show it again.' }, 201);
}
