// SQ-809. The claim reaper's query, in a module a script can actually load.
//
// This lived in model.ts, and `scripts/claim-reaper.mjs` imported it from there.
// It never once worked. The cron has failed on every run since the reaper was
// added in PR #107 on 2026-08-29, because Node cannot load model.ts at all:
//
//   - model.ts imports `./db` and `@/lib/claim-lease`. The scripts import .ts
//     directly and Node STRIPS types rather than compiling them, so Node also
//     has to RESOLVE those. It resolves by the ESM rules, which need an explicit
//     extension and know nothing about tsconfig `paths`.
//   - and past that, model.ts reaches `src/lib/api.ts`, which imports
//     `next/server`. Next exposes no such subpath to Node, so no amount of
//     resolution help makes that import load outside a bundler.
//
// So a cron cannot import model.ts, and should not want to: it needs one query,
// not the application. reapClaims had exactly one caller, the reaper itself, so
// moving it costs nothing and the import graph here is two leaves deep.
//
// The extensions below are explicit ON PURPOSE. `allowImportingTsExtensions` is
// already set in tsconfig, so tsc is happy, and Node can resolve them without a
// loader.
import { tx } from './db.ts';
import { OFFLINE_AFTER_MINUTES } from './claim-lease.ts';

export async function reapClaims(offlineAfterMinutes: number = OFFLINE_AFTER_MINUTES) {
  return tx(async (c) => {
    const reaped = await c.q<{ id: string; project_id: string; key: string; handle: string; reason: string }>(
      `update squareup.issues i
          set claim_actor_id = null, claim_at = null, claim_expires_at = null
         from squareup.actors a
        where a.id = i.claim_actor_id
          and (i.claim_expires_at <= now()
               or a.last_seen_at < now() - ($1::int * interval '1 minute'))
       returning i.id, i.project_id, i.key, a.handle,
                 case when i.claim_expires_at <= now() then 'lease_expired'
                      else 'holder_offline' end as reason`,
      [offlineAfterMinutes]
    );
    for (const r of reaped) {
      // One event per reaped claim, and it names WHICH rule fired. A reaper that
      // silently frees work is indistinguishable from a race, and the holder
      // deserves to be able to read why its ticket left.
      await c.q(
        `insert into squareup.events (issue_id, project_id, actor_id, kind, payload)
         values ($1,$2,null,'issue.claim_reaped',
                 jsonb_build_object('reason', $3::text, 'holder', $4::text))`,
        [r.id, r.project_id, r.reason, r.handle]
      );
    }
    return reaped;
  });
}
