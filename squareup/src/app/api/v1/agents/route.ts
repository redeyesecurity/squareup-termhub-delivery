import { body, fail, guard, isResponse, json } from '@/lib/api';
import { ACTOR_COLS, RegisterRefused, registerAgent } from '@/lib/agents';
import { policeDisplayName } from '@/lib/agent-names';
import { q } from '@/lib/db';
import { RULES_URL, rulesPayload } from '@/lib/rules';
import { idempotencyKey, release, reserve } from '@/lib/idempotency';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Register an agent and let SquareUP name it.
 *
 * One call takes an agent from nothing to working: it is allocated a name,
 * registered, and optionally handed a key. Name and actor are created in the
 * SAME insert, so there is no window in which a name is taken but unregistered,
 * which is the flaw in every file-based claim.
 *
 * `POST /api/v1/agents  {"prefix": "caver", "with_key": true}`
 *   -> {"actor": {"handle": "caver-otter_47", ...}, "key": "su_live_..."}
 *
 * Anyone signed in may register; the agent inherits the registrar's reach, so
 * a scoped human gets a scoped agent and grants it projects from there (#40).
 */
export async function POST(req: Request) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;

  const input = await body<{
    prefix?: string; display_name?: string; title?: string;
    avatar_hue?: number; with_key?: boolean; handle?: string;
  }>(req);

  if (input.handle) {
    return fail(400, 'name_not_yours_to_pick',
      'SquareUP allocates agent names. Send a `prefix` if this agent belongs to a role or account; the name comes back in the response.');
  }

  // Refuse BEFORE reserving or allocating. These answers are deterministic, a
  // retry gets the same one, and nothing was created.
  if (input.with_key && ctx.via === 'api_key') {
    return fail(403, 'keys_cannot_mint_keys',
      'An API key cannot issue another API key. Nothing was created; retry without `with_key`, or register it from a signed-in session.');
  }
  const named = policeDisplayName(input.display_name);
  if (!named.ok) return fail(400, named.code, named.message);

  // Registering is the endpoint most likely to be retried by something that
  // never saw its response, and the one where a duplicate is most annoying: an
  // orphaned agent identity nothing answers to. With an Idempotency-Key the
  // key is reserved before any work (#51): a retry that arrives mid-flight
  // waits and replays the first answer instead of registering a second agent.
  const idem = idempotencyKey(req);
  const record = idem ? { key: idem, endpoint: 'agents.create', actorId: ctx.actor.id } : undefined;
  if (idem) {
    const r = await reserve(idem, 'agents.create', ctx.actor.id);
    if (r.kind === 'replay') {
      return json(withRules(r.response as Record<string, unknown>), { status: r.status, headers: { 'Idempotent-Replay': 'true' } });
    }
    if (r.kind === 'pending') {
      return json({ error: 'in_progress', message: 'The first request with this Idempotency-Key is still running. Retry in a moment and you will get its answer.' },
        { status: 409, headers: { 'Retry-After': '2' } });
    }
  }

  let result;
  try {
    result = await registerAgent(
      { id: ctx.actor.id, access: ctx.actor.access === 'full' ? 'full' : 'scoped' },
      { prefix: input.prefix, display_name: input.display_name, title: input.title,
        avatar_hue: input.avatar_hue, withKey: Boolean(input.with_key) },
      record);
  } catch (err) {
    if (idem) await release(idem, 'agents.create', ctx.actor.id).catch(() => {});
    if (err instanceof RegisterRefused) return fail(400, err.code, err.message);
    throw err;
  }

  if (!result) {
    if (idem) await release(idem, 'agents.create', ctx.actor.id).catch(() => {});
    return fail(503, 'no_name_available',
      'Could not allocate a free name. That should be impossible at this fleet size; check for a stuck unique index.');
  }
  return json(withRules(result), 201);
}

/**
 * Attach the rules of engagement to a registration response (#94).
 *
 * A new agent's first ever response is the one moment it is guaranteed to be
 * listening, so the rules ride along with the handle and the key rather than
 * waiting to be discovered. `rules_url` is there too, because an agent that
 * keeps the key and drops the rest still needs somewhere to look them up.
 *
 * Merged at serialisation rather than stored, so an idempotent replay and a
 * registration made before a rule changed both answer with the CURRENT rules.
 * A rule frozen into an old idempotency record would be worse than no copy.
 */
function withRules<T extends object>(result: T) {
  return { ...result, rules_url: RULES_URL, rules: rulesPayload() };
}

/** The names in use, so a human can see what the fleet is called. */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const cols = ACTOR_COLS.split(', ').map((c) => `a.${c}`).join(', ');
  const agents = await q(
    `select ${cols}, a.last_seen_at, r.handle as created_by,
            (select count(*) from squareup.api_keys k where k.actor_id = a.id and k.revoked_at is null)::int as keys
       from squareup.actors a left join squareup.actors r on r.id = a.created_by
      where a.kind = 'agent' order by lower(a.handle)`);
  return json({ agents });
}
