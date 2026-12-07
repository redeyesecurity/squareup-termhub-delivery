import { q, q1 } from './db';
import { afterResponse, currentRequest, logger } from './logger';
import {
  misbehaviourVerdict,
  repeatLimit,
  strikeCodes,
  STRIKE_RETENTION_HOURS,
  STRIKE_WINDOW_MINUTES,
  type MisbehaviourAlert,
} from './misbehaviour';
import { RULES, RULE_BY_CODE } from './rules';

/**
 * The side-effect half of the misbehaviour detectors (SQ-350).
 *
 * `misbehaviour.ts` next door decides what a run of refusals MEANS and is
 * import-free so a check script can load it. This half is the writes: record
 * the strike, count the window, and hand the verdict to the quarantine SQ-349
 * built. Same split as log.ts against logger.ts.
 *
 * WHERE IT IS CALLED FROM, AND WHY THERE. `fail()` in api.ts, which is the one
 * place a /api/v1 refusal is built. That is the same argument SQ-349 used for
 * putting the quarantine refusal in `guard()`: a detector wired into the
 * handlers that raise interesting codes is a detector that a route added
 * tomorrow silently opts out of, and this repo has the scar. One choke point in
 * and one choke point out.
 *
 * NOTHING HERE RUNS ON THE REQUEST PATH. The whole of it is scheduled with
 * `after`, so a detector can never add latency to a request, and a database
 * that is down can never turn a refusal into a 500. The cost is that a frozen
 * instance drops a strike, which delays a quarantine and cannot cause one.
 *
 * THE REQUEST THAT TRIPS IT STILL GETS THE ANSWER IT ASKED FOR. The quarantine
 * lands microseconds after the response, so the tripping request is refused for
 * whatever it did wrong and the NEXT write is the one that comes back
 * `quarantined`. That ordering is deliberate: a refusal that changed its own
 * meaning depending on how many times you had sent it before would be the
 * least debuggable thing in the API.
 */

/**
 * The codes that count, derived once from the rules rather than listed here.
 *
 * A rule added to rules.ts tomorrow is detected the moment it ships, and a code
 * that is not a rule refusal (a malformed body, a missing key, an
 * unauthenticated request with nobody behind it) never counts, because an agent
 * could not have read that one beforehand.
 */
const STRIKE_CODES = strikeCodes(RULES);

/** True when this refusal is one the detectors count. Cheap, and checked first. */
export function countsAsStrike(code: string): boolean {
  return STRIKE_CODES.has(code);
}

/**
 * Record a refusal against the caller, and quarantine them if it is the last
 * one they had coming.
 *
 * Called synchronously from `fail()` and returns immediately: everything below
 * the scheduling call happens after the response has been sent.
 *
 * `ctx.finished` is the same guard the access line uses. A route that builds
 * two responses returns the first one, so only the first refusal is a strike;
 * without this a handler that constructs a refusal it then discards would be
 * counted against the caller.
 */
export function recordRefusal(code: string): void {
  if (!countsAsStrike(code)) return;
  const ctx = currentRequest();
  if (!ctx || ctx.finished || !ctx.actorId) return;
  const strike = {
    actorId: ctx.actorId,
    handle: ctx.actorHandle ?? ctx.actorId,
    code,
    method: ctx.method,
    path: ctx.path,
    requestId: ctx.requestId,
  };
  afterResponse(() => detect(strike));
}

interface Strike {
  actorId: string;
  handle: string;
  code: string;
  method: string;
  path: string;
  requestId: string;
}

/**
 * Persistence gives up after this many consecutive failures, per instance.
 *
 * Straight from the logger's `PERSIST_FAILURE_LIMIT` and for the same reason:
 * without it, a missing table or a database that is down turns every refusal
 * into another failing round trip, and the detector becomes the load at exactly
 * the moment the site is already unwell. Never re-armed, because a new function
 * instance is the granularity a deploy or a recovery already has.
 */
const FAILURE_LIMIT = 3;
let failures = 0;

async function detect(strike: Strike): Promise<void> {
  if (failures >= FAILURE_LIMIT) return;
  try {
    await record(strike);
    failures = 0;
  } catch (err) {
    failures++;
    if (failures === FAILURE_LIMIT) {
      logger.error('detector.disabled',
        `misbehaviour detection failed ${FAILURE_LIMIT} times in a row, this instance has stopped trying`,
        { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

async function record(strike: Strike): Promise<void> {
  // Insert and prune in one statement. The prune is bounded to this actor and
  // rides the `(actor_id, code, at desc)` index by its leading column, so it is
  // a handful of rows on a write that was happening anyway rather than a cron
  // job somebody has to remember to schedule.
  await q(
    `with pruned as (
       delete from squareup.actor_strikes
        where actor_id = $1 and at < now() - ($5::int * interval '1 hour')
     )
     insert into squareup.actor_strikes (actor_id, code, method, path, request_id)
     values ($1, $2, $3, $4, $6)`,
    [strike.actorId, strike.code, strike.method, strike.path, STRIKE_RETENTION_HOURS, strike.requestId]
  );

  // One round trip for both counts and the three facts about the actor that
  // decide whether a verdict may act at all. Read AFTER the insert, so the
  // strike just recorded is in the window: a separate statement rather than a
  // CTE precisely because a data-modifying CTE and its reader share one
  // snapshot, and the row would be invisible to itself.
  const facts = await q1<{
    kind: string; is_admin: boolean; quarantined: boolean; repeats: number; paths: number;
  }>(
    `select a.kind, a.is_admin, (a.quarantined_at is not null) as quarantined,
            coalesce(s.repeats, 0)::int as repeats,
            coalesce(s.paths, 0)::int as paths
       from squareup.actors a
       left join lateral (
         select count(*) filter (where method = $3 and path = $4) as repeats,
                count(distinct path) as paths
           from squareup.actor_strikes
          where actor_id = a.id and code = $2 and at > now() - ($5::int * interval '1 minute')
       ) s on true
      where a.id = $1`,
    [strike.actorId, strike.code, strike.method, strike.path, STRIKE_WINDOW_MINUTES]
  );
  if (!facts) return;

  const verdict = misbehaviourVerdict({
    code: strike.code,
    method: strike.method,
    path: strike.path,
    repeats: facts.repeats,
    paths: facts.paths,
    windowMinutes: STRIKE_WINDOW_MINUTES,
    actorKind: facts.kind,
    isAdmin: facts.is_admin,
    alreadyQuarantined: facts.quarantined,
    rule: RULE_BY_CODE.get(strike.code)?.id,
  });
  if (verdict.kind === 'none') return;
  await quarantine(strike, facts, verdict);
}

async function quarantine(
  strike: Strike,
  facts: { repeats: number; paths: number },
  verdict: MisbehaviourAlert
): Promise<void> {
  // Imported here rather than at the top because model.ts imports api.ts, and
  // api.ts is what imports this file: a static import would close that ring.
  // The cost is nothing, since this line only runs on the rare request that
  // actually trips a detector, and by then the response is long gone.
  const { setQuarantine } = await import('./model');
  await setQuarantine(
    { id: strike.actorId, handle: strike.handle },
    true,
    // No actor did this, so `quarantined_by` stays null. Writing a stand-in
    // actor id in there would make the audit trail say a person decided, and
    // the whole point of the event payload below is that it says a detector
    // did and shows its working.
    null,
    verdict.reason,
    {
      by: 'detector',
      detector: verdict.kind,
      code: strike.code,
      rule: RULE_BY_CODE.get(strike.code)?.id ?? null,
      method: strike.method,
      path: strike.path,
      repeats: facts.repeats,
      repeat_limit: repeatLimit(strike.code),
      distinct_paths: facts.paths,
      window_minutes: STRIKE_WINDOW_MINUTES,
      request_id: strike.requestId,
    }
  );
  // A warn record as well as the event, because the event stream answers "what
  // happened to this actor" and the log answers "what happened at 14:20", and
  // an automatic quarantine is a thing somebody will come looking for from
  // either end.
  logger.warn('quarantine.detected',
    `${strike.handle} quarantined by the ${verdict.kind} detector: ${verdict.reason}`,
    { detector: verdict.kind, code: strike.code, repeats: facts.repeats, distinct_paths: facts.paths });
}
