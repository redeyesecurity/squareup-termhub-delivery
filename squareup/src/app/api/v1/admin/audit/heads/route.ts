import { fail, guard, isResponse, json } from '@/lib/api';
import { q } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Every tenant's last anchor (SQ-987 slice 1, redeye_squareup#272). Admin only, same reasoning as the anchor route: this names what has been proven externally and what has not. */
export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  if (!ctx.actor.is_admin) return fail(403, 'forbidden', 'Reading audit anchor heads needs an admin actor.');

  const heads = await q(
    `select tenant, seq, hash, at, anchored_at, locker_id, digest
       from squareup.audit_chain_heads
      order by tenant`
  );
  // Where the chain is incomplete (#466). `write_failed`: audit rows that
  // could not be written, each with an `audit.write_failed` row in the chain
  // in its place. `write_lost`: losses the chain cannot show (that row failed
  // too), from app_logs, so only as far back as its 14-day retention. A read
  // failure is null, never zero.
  const [failed, lost] = await Promise.all([
    q<{ tenant: string; n: number; refused: number; last_seq: string; last_at: string }>(
      `select tenant, count(*)::int as n,
              count(*) filter (where detail->>'outcome' = 'refused')::int as refused,
              max(seq) as last_seq, max(at) as last_at
         from squareup.audit_events
        where action = 'audit.write_failed'
        group by tenant
        order by tenant`).catch(() => null),
    q<{ tenant: string; n: number; last_ts: string }>(
      `select coalesce(fields->>'tenant', 'default') as tenant, count(*)::int as n, max(ts) as last_ts
         from squareup.app_logs
        where event = 'audit.write_lost'
        group by 1
        order by 1`).catch(() => null),
  ]);
  return json({ heads, write_failed: failed, write_lost_14d: lost });
}
