import { NextResponse } from 'next/server';
import { authenticateDetailed, canWrite, isAuthRefusal, type AuthContext } from './auth';
import { can, insufficientRoleMessage, roleOn, scopeFor, type Scope } from './access';
import { atLeast, type Capability } from './rbac';
import { QUARANTINE_ROOM, quarantineRefusal } from './quarantine';
import { RULES_URL, RULE_BY_CODE } from './rules';
import { beginRequest, currentRequestId, finishRequest, noteActor } from './logger';
import { recordRefusal } from './detector';
import { q1 } from './db';
import { checkUnauthApiThrottle, clientIp, recordUnauthApiAttempt } from './throttle';
import { resolveIssueKey } from './issue-key';

/**
 * The success half of every /api/v1 response.
 *
 * It closes the request's log record on the way out (SQ-484). This and `fail`
 * are the only two places an API response is built, so putting the access line
 * here is what makes it impossible for a new route to be added without one.
 */
export function json(data: unknown, init?: number | ResponseInit) {
  const resInit = typeof init === 'number' ? { status: init } : init;
  const status = (typeof init === 'number' ? init : init?.status) ?? 200;
  finishRequest(status);
  return NextResponse.json(data as never, resInit);
}

/**
 * A success that is a document rather than data: the sprint report (#414) is
 * served as the HTML its email carries. Here beside `json` so it closes the
 * access line the same way, and so a route that answers with HTML still never
 * builds its own response (scripts/guard-coverage-check.mjs).
 */
export function html(body: string, status = 200) {
  finishRequest(status);
  return new NextResponse(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * A refusal, with a pointer back to the rule behind it when there is one (#94).
 *
 * The pointer is attached HERE rather than at each call site on purpose. The
 * codes that enforce a rule are raised from several places: `chat_not_for_code`
 * comes out of chatGuard, `not_in_active_sprint` arrives as an HttpError thrown
 * deep in claimIssue and re-thrown by the route, `keys_cannot_mint_keys` is
 * raised in two different routes. Editing every one of those would mean the
 * next refusal added quietly ships without a pointer, which is the failure this
 * repo keeps repeating. Deriving it from the code means a new call site gets it
 * for free and the anti-stale check has one place to look.
 *
 * `extra` is spread last so a caller can still override anything here.
 *
 * It is also where a refusal becomes a STRIKE (SQ-350). The detectors count
 * runs of the same rule refusal from the same caller, and they hang off this
 * function for the same reason the pointer above does: the codes that enforce a
 * rule are raised from several places, and a detector wired into those places
 * one at a time is a detector the next refusal quietly ships without.
 */
export function fail(status: number, code: string, message: string, extra?: Record<string, unknown>) {
  const rule = RULE_BY_CODE.get(code);
  // The refusal carries the request id it was raised under (SQ-484), so the
  // caller holds the one string that finds the server-side record of it. The
  // same id is on the response header; it is repeated in the body because a
  // caller that is looking at a refusal is reading the body, and an agent
  // pasting an error into a ticket pastes the body. It goes in ABOVE the rule
  // pointer so that pointer stays immediately before `extra`, which is the
  // adjacency scripts/rules-check.mjs reads to prove `extra` still spreads last.
  const requestId = currentRequestId();
  // Before `finishRequest`, which is what marks the request as answered: the
  // detector reads that flag to be sure it is counting the response the route
  // actually returned rather than one it built and threw away.
  recordRefusal(code);
  finishRequest(status, { code });
  return NextResponse.json({
    error: {
      code,
      message,
      ...(requestId ? { request_id: requestId } : {}),
      ...(rule ? { rule: rule.id, rules_url: RULES_URL } : {}),
      ...(extra ?? {}),
    },
  }, { status });
}

/** Guard for /api/v1 handlers. Returns the context, or a Response to return as-is. */
export interface GuardContext extends AuthContext {
  scope: Scope;
}

export async function guard(
  req: Request,
  opts: { write?: boolean; room?: string } = {}
): Promise<GuardContext | Response> {
  // Opens the request's logging context (SQ-484). Every /api/v1 route starts
  // here, so this is where the request id minted at the edge becomes ambient:
  // nothing downstream has to thread it through, and nothing has to remember to
  // start it. The routes that do not guard call `beginRequest` themselves: the
  // webhook receiver, login, logout, the share view, the OpenAPI document and
  // the SSE stream, which authenticates by hand because EventSource cannot set
  // headers. It is idempotent, so calling both is harmless.
  beginRequest(req);
  const ctx = await authenticateDetailed(req);
  if (isAuthRefusal(ctx)) {
    // A valid key behind a deactivated actor is not a probe, so it is not
    // counted against the address, and it is told the real reason (SQ-1220).
    return fail(403, 'actor_inactive',
      `The key is valid but its actor ${ctx.handle} is deactivated. An admin can restore it with PATCH /api/v1/actors/${ctx.handle} {"active": true}.`,
      { handle: ctx.handle });
  }
  if (!ctx) {
    // Every /api/v1 route funnels through here, which makes this the one place
    // an unauthenticated probe can be counted. It has to be counted in the app:
    // both Cloudflare skips are satisfied by a header the caller writes for
    // themselves, so the edge cannot be relied on to stop one (SQ-256).
    const ip = clientIp(req);
    const verdict = await checkUnauthApiThrottle(ip);
    if (verdict.blocked) {
      return fail(429, 'too_many_attempts',
        'Too many unauthenticated requests from this address. Slow down and use a valid key.',
        { retry_after_seconds: verdict.retryAfterSeconds });
    }
    await recordUnauthApiAttempt(ip);
    return fail(401, 'unauthenticated', 'Provide a SquareUP API key as `Authorization: Bearer su_live_...`, or sign in.');
  }
  // Who the request turned out to be, attached to the log context so every
  // record after this point says so, including the access line at the end.
  // As early as authentication allows, because the refusals raised BELOW are
  // the ones most worth attributing: a `quarantined` row with no handle on it
  // is a record of somebody being stopped and no record of who (SQ-350, which
  // reads the actor off this context to count a strike against it).
  noteActor(ctx.actor);
  if (opts.write && !canWrite(ctx)) {
    return fail(403, 'forbidden', 'This API key is read-only.');
  }
  // Quarantine (SQ-349). Every write in /api/v1 arrives here with
  // `write: true`, so this one line is the whole enforcement rather than a
  // check per route, which is the shape the reach hole taught this repo to
  // use. `opts.room` is the chat room a write posts INTO, passed only by the
  // two routes that write into one; anything that does not name a room is not
  // a write into the quarantine room and is refused.
  if (opts.write) {
    const refused = quarantineRefusal(ctx.actor, opts.room);
    if (refused) return fail(403, refused.code, refused.message, { room: QUARANTINE_ROOM });
  }
  // The one-time-password lock has to hold here too, not just on the pages.
  // Without this it is UI-only: the pages redirect to /settings/account while
  // the same session reads every project and room straight off the API, which
  // makes the promise the account page prints ("the rest of SquareUP is closed
  // until you do") untrue. Agents are unaffected: they carry a key, not a
  // password, so must_change_password is never set on them.
  if (ctx.via === 'session' && ctx.actor.must_change_password) {
    return fail(403, 'password_change_required',
      'This account is signed in with a one-time password. Set your own at /settings/account first.');
  }
  // Attached here rather than fetched per route, so every /api/v1 handler has
  // the same answer to "what may this caller see" without asking for it.
  return { ...ctx, scope: await scopeFor(ctx.actor) };
}

export function isResponse(v: unknown): v is Response {
  return v instanceof Response;
}

export async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

/**
 * `body<T>()` CASTS, it does not validate. TypeScript is gone at runtime, so a
 * field typed `boolean` can arrive as anything the caller felt like sending.
 * That is how a value typed `active?: boolean` ended up interpolated into SQL
 * as a crafted string (#10): the type said boolean, the request said otherwise.
 *
 * Anywhere a body value reaches SQL, a database column with a real type, or a
 * branch, coerce it here first. Undefined stays undefined so "not sent" and
 * "sent as false" remain different things.
 */
export function asBoolean(value: unknown): boolean | undefined | typeof INVALID {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  return INVALID;
}

export const INVALID = Symbol('invalid');

export function invalidField(field: string, expected: string) {
  return fail(400, 'invalid_request', `\`${field}\` must be ${expected}.`);
}

/**
 * The sentence SQ-250 settled on for a value outside a constrained set: name
 * the allowed values, quote what arrived, and say nothing happened. It lives
 * here rather than at either call site because there are two of them and they
 * refuse in different shapes: `enumRefusal` below returns a Response, for a
 * route handler that returns one, while model.ts throws the HttpError form
 * because it validates inside the model layer. One sentence, so a caller that
 * learned this refusal from `POST /issues` reads the same thing everywhere.
 */
export function enumMessage(field: string, value: unknown, allowed: readonly string[]): string {
  return `\`${field}\` must be one of: ${allowed.join(', ')}. Got ${JSON.stringify(value)}. Nothing was changed.`;
}

/**
 * A 400 to return as-is, or null when the value is absent or in the set.
 *
 * Absent is not a refusal: every column this guards has a database default or
 * an inferred value, so "not sent" is a normal request. Anything that is not a
 * string in the list is, including a number or an object, because the cast in
 * `body<T>()` is not a check.
 */
export function enumRefusal(field: string, value: unknown, allowed: readonly string[]): Response | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && allowed.includes(value)) return null;
  return fail(400, 'invalid_enum', enumMessage(field, value, allowed));
}

/** Small helper for building `where` clauses without string-concat mistakes. */
export class Where {
  private parts: string[] = [];
  readonly params: unknown[] = [];
  add(sql: string, ...values: unknown[]) {
    let i = this.params.length;
    const rendered = sql.replace(/\?/g, () => `$${++i}`);
    this.parts.push(rendered);
    this.params.push(...values);
    return this;
  }
  clause(prefix = 'where'): string {
    return this.parts.length ? `${prefix} ${this.parts.join(' and ')}` : '';
  }
  get next(): number {
    return this.params.length + 1;
  }
}


/* --------------------------------------------------------------- capability */

/**
 * Gate a write on a role, not just on having a key.
 *
 * Read scoping (#3) decided what an actor can SEE. This decides what it can DO
 * there, which until now was only "has a write-scoped key and maybe is_admin".
 * Returns a Response to return as-is, or null to carry on.
 */
export function requireCapability(
  ctx: GuardContext,
  capability: Capability,
  projectId: string,
  epicId?: string | null
): Response | null {
  if (can(ctx.scope, capability, projectId, epicId)) return null;
  const role = roleOn(ctx.scope, projectId, epicId);
  return fail(403, 'insufficient_role', insufficientRoleMessage(ctx.scope, capability, projectId, epicId),
    { role, required_for: capability });
}

/**
 * Editing an issue. A contributor may edit work that is theirs (they filed it,
 * hold it, or it is assigned to them); anything else needs maintainer. That is
 * the distinction that makes `contributor` a useful role rather than a
 * read-only one with extra steps.
 */
export async function requireIssueWrite(
  ctx: GuardContext,
  issue: { id: string; project_id: string; epic_id?: string | null; reporter_id?: string | null;
           assignee_id?: string | null; claim_actor_id?: string | null },
  capability: Capability = 'issue.edit'
): Promise<Response | null> {
  const epicId = issue.epic_id ?? null;
  if (can(ctx.scope, capability, issue.project_id, epicId)) return null;

  const mine =
    issue.reporter_id === ctx.actor.id ||
    issue.assignee_id === ctx.actor.id ||
    issue.claim_actor_id === ctx.actor.id;
  if (mine && atLeast(roleOn(ctx.scope, issue.project_id, epicId), 'contributor')) return null;

  return requireCapability(ctx, capability, issue.project_id, epicId);
}

/**
 * Resolve the project (and epic) an issue key belongs to, for the checks
 * above. Falls through `issue_key_aliases` first (#285, SQ-885, SQ-1298), so
 * every route that gates a write on `issueContext` (PATCH, DELETE,
 * transition, claim, comments) keeps working against a ticket's old key
 * after it moves, the same as `getIssue` (model.ts) does for reads.
 */
export async function issueContext(key: string) {
  const resolved = await resolveIssueKey(key);
  if (!resolved) return null;
  return q1<{
    id: string; key: string; external_ref: string | null; project_id: string; epic_id: string | null;
    reporter_id: string | null; assignee_id: string | null; claim_actor_id: string | null;
    team_key: string | null;
  }>(
    `select i.id, i.key, i.external_ref, i.project_id, i.epic_id, i.reporter_id, i.assignee_id, i.claim_actor_id,
            t.key as team_key
       from squareup.issues i
       left join squareup.teams t on t.id = i.team_id
      where i.id = $1`, [resolved.id]);
}
