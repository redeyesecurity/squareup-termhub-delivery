import { body, fail, guard, isResponse, issueContext, json, requireCapability, requireIssueWrite } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { deleteIssue, getIssue, HttpError, claimOnWrite, updateIssue, type UpdateIssueInput } from '@/lib/model';
import { normalizeLabels } from '@/lib/labels';
import { type Status } from '@/lib/types';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Exactly the keys updateIssue reads. Anything else is refused rather than dropped (#52). */
const PATCHABLE = [
  'title', 'body_markdown', 'status', 'type', 'priority', 'story_points', 'estimate_hours',
  'assignee', 'team', 'epic', 'parent', 'sprint_id', 'due_date', 'start_date', 'resolution', 'rank',
  // SQ-1588: a triage field like priority and rank, so it takes no claim; the
  // model applied it all along and only this list refused it.
  'labels',
];

type Params = { params: Promise<{ key: string }> };

export async function GET(req: Request, { params }: Params) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const issue = await getIssue(key, ctx.scope);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);

  const [children, links, codeLinks, comments] = await Promise.all([
    q(`select i.key, i.title, i.type, i.priority, s.name as status_name, s.category as status_category
         from squareup.issues i join squareup.statuses s on s.id = i.status_id
        where i.parent_id = $1 or i.epic_id = $1 order by i.rank`, [issue.id]),
    q(`select l.type, l.id,
              case when l.from_id = $1 then 'outward' else 'inward' end as direction,
              o.key, o.title, o.type as issue_type, s.name as status_name, s.category as status_category
         from squareup.issue_links l
         join squareup.issues o on o.id = case when l.from_id = $1 then l.to_id else l.from_id end
         join squareup.statuses s on s.id = o.status_id
        where l.from_id = $1 or l.to_id = $1`, [issue.id]),
    q(`select * from squareup.code_links where issue_id = $1 order by created_at`, [issue.id]),
    q(`select c.*, a.handle, a.display_name, a.kind as actor_kind, a.avatar_hue
         from squareup.comments c join squareup.actors a on a.id = c.author_id
        where c.issue_id = $1 order by c.created_at`, [issue.id]),
  ]);

  // SQ-987 slice 1: every issue read is audited, not just writes. This is
  // the one GET in the instrumented set, deliberately, because a case record
  // being READ is itself the fact a SOC audit has to answer for later.
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'issue.read', objectType: 'issue', objectId: issue.key, projectKey: issue.project_key as string | null,
  });

  // The version rides an ETag as well as the body (SQ-78). A caller that
  // already speaks HTTP conditional requests needs no new field, and a caller
  // reading JSON needs no new header. Weak-comparison "W/" is deliberately not
  // used: this is an exact counter, not a semantically-equivalent body.
  return json(
    { issue, children, links, code_links: codeLinks, comments },
    { headers: { ETag: `"${issue.version}"`, 'X-Issue-Version': String(issue.version) } }
  );
}

export async function PATCH(req: Request, { params }: Params) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const target = await issueContext(key);
  if (!target) return fail(404, 'issue_not_found', `No issue ${key}`);
  const denied = await requireIssueWrite(ctx, target);
  if (denied) return denied;

  // A field this endpoint would silently drop is a 400, not a 200 that
  // changed nothing (#52). `status_id` is what GET returns and the natural
  // thing to send back; the write field is `status`, the name.
  const raw = await body<Record<string, unknown>>(req);
  // `expected_version` is the precondition, not a field (SQ-306); it is read
  // below. `override_sprint`, `override_blocked` and `reason` are not either:
  // they are the escape hatch the `not_in_active_sprint` and
  // `blocked_by_open_issue` 409s below advertise. Refusing them here as unknown
  // fields sent a caller who read the refusal in a circle: the error names a
  // remedy this endpoint would not accept (SQ-875).
  const SCOPE_FIELDS = ['expected_version', 'override_sprint', 'override_blocked', 'reason'];
  const unknown = Object.keys(raw).filter((k) => !SCOPE_FIELDS.includes(k) && !PATCHABLE.includes(k));
  // SQ-1588: the label list is validated here rather than in the model, so a
  // bad payload is a 400 that names the problem and never reaches the write.
  if (raw.labels !== undefined) {
    const v = normalizeLabels(raw.labels);
    if (!v.ok) return fail(400, 'bad_labels', `labels: ${v.reason}. Nothing was changed.`);
    raw.labels = v.labels;
  }
  if (unknown.length) {
    const hint = unknown.includes('status_id')
      ? 'Set `status` to the status name; `status_id` is read-only.'
      : unknown.includes('external_ref')
          ? '`external_ref` is read-only through this endpoint; nothing writes it yet (SQ-130).'
          : unknown.includes('external_url')
            ? '`external_url` is read-only through this endpoint; Caver stamps it (#248).'
            : undefined;
    return fail(400, 'unknown_field',
      `PATCH does not accept: ${unknown.join(', ')}. ${hint ?? 'Nothing was changed.'}`,
      { unknown, accepted: [...PATCHABLE, ...SCOPE_FIELDS], ...(hint ? { hint } : {}) });
  }

  // Optimistic concurrency (SQ-78). The caller sends the version it last read
  // (GET's issue.version) and a write against a newer row is a 409, nothing
  // written. Absent means the old last-writer-wins behaviour, kept so this does
  // not break every existing caller on the day it lands; SQ-234 tracks making
  // it required.
  //
  // Three carriers, because the standard one does not arrive (SQ-306): the
  // host's CDN owns conditional headers, so `If-Match` never reached this
  // handler in production and the check was inert for as long as it existed.
  // `expected_version` in the body cannot be stripped by any edge and is the
  // documented carrier; `X-If-Match` is the header form for a caller that would
  // rather not touch its payload; `If-Match` is still read for a caller behind
  // no edge. Two carriers that disagree are a 400, not a coin toss.
  //
  // A malformed precondition is refused rather than ignored, for the reason
  // #52 gives about unknown fields: silently dropping it turns a safety the
  // caller believes they have into one they do not.
  const {
    expected_version: expectedRaw, override_sprint, override_blocked, reason, ...fields
  } = raw as Record<string, unknown> & {
    expected_version?: unknown; override_sprint?: boolean; override_blocked?: boolean; reason?: string;
  };
  const carriers: Array<[string, unknown]> = [];
  if (expectedRaw !== undefined) carriers.push(['expected_version', expectedRaw]);
  for (const name of ['x-if-match', 'if-match']) {
    const v = req.headers.get(name);
    if (v !== null) carriers.push([name, v]);
  }
  let expectedVersion: number | undefined;
  for (const [name, value] of carriers) {
    const parsed = typeof value === 'number' ? value : Number(String(value).trim().replace(/^W\//, '').replace(/^"|"$/g, ''));
    if (!Number.isInteger(parsed) || parsed < 1) {
      return fail(400, 'bad_if_match',
        `${name} must be the integer version from GET (issue.version). Got ${JSON.stringify(value)}. Nothing was changed.`);
    }
    if (expectedVersion !== undefined && expectedVersion !== parsed) {
      return fail(400, 'bad_if_match',
        `expected_version and the If-Match header disagree (${expectedVersion} vs ${parsed}). Send one, or the same value in both. Nothing was changed.`);
    }
    expectedVersion = parsed;
  }

  // The claim is only a lock if the write path honours it. Doing work on an
  // issue someone else holds is refused; doing work on a free one takes it, so
  // an agent cannot ship a change while the board still shows the issue
  // unclaimed and Open, which is how SQ-237 got worked invisibly.
  // Wrapped, because `claimOnWrite` has TWO ways of refusing and only one of
  // them is a return value. A claim held by someone else comes back as
  // `{ok:false}`; a blocker refusal is THROWN, as HttpError(409,
  // blocked_by_open_issue), from claimIssue by way of blockerScopeDecision.
  // This call sat outside the try below, so the thrown one escaped the handler
  // that turns HttpError into a response and Next rendered it as a 500.
  //
  // Every issue with an inward `blocks` link was therefore uneditable by an
  // agent: not its status, not its title, not its body, and a no-op PATCH that
  // changed nothing failed the same way. It only ever bit agents, because
  // claimOnWrite returns early for a human actor, which is why it went unseen
  // while five blocked tickets sat unreconcilable (#150).
  //
  // A deliberate refusal delivered as a 500 is worse than the refusal itself:
  // it reads as an outage, so the caller retries instead of reading the reason.
  //
  // SQ-876: exempt status transitions INTO todo category from claiming, since
  // reopening something is the opposite of starting work on it. Only applies when
  // status is the only work field changing.
  //
  // SQ-1674: the same for transitions INTO a done category. Finishing a ticket
  // is not taking its lane either, and routing it through the claim meant the
  // blocker gate refused it: any ticket with an unresolved inward `blocks` link
  // answered 409 blocked_by_open_issue to its own close, and the fleet's only
  // automated closer (the evidence sidecar, an agent actor that holds no
  // claim) could not close it however good the [done-evidence] was. A blocker
  // is a reason not to START work, not a reason to refuse evidence that the
  // work is finished and merged.
  const workFieldsInRequest = Object.keys(fields).filter((k) => ['status', 'resolution', 'assignee'].includes(k));
  const onlyStatusChanging = workFieldsInRequest.length === 1 && workFieldsInRequest[0] === 'status';
  let shouldSkipClaim = false;
  if (onlyStatusChanging && typeof fields.status === 'string') {
    // `target` is already resolved through the alias fallthrough above
    // (issueContext), so its project_id is used directly rather than a
    // second raw `upper(key)` lookup that would miss on a moved key (#287).
    const targetStatus = await q1<Status>(
      `select * from squareup.statuses where project_id = $1 and lower(name) = lower($2)`,
      [target.project_id, fields.status]
    );
    shouldSkipClaim = targetStatus?.category === 'todo' || targetStatus?.category === 'done';
  }

  let lock: Awaited<ReturnType<typeof claimOnWrite>>;
  try {
    if (shouldSkipClaim) {
      // SQ-876: a status-only transition INTO a todo category is the opposite of
      // starting work, so it must not take the lock. Reopening a wrongly-closed
      // ticket was silently claiming it and starving the scheduler. SQ-1674: a
      // transition INTO a done category is the end of the work and takes no
      // lock either, so a blocked ticket can be closed on its evidence.
      lock = { ok: true, claimed: false };
    } else {
      // Same escape hatch POST /claim takes (#118, #103), forwarded here so the
      // 409s below are not a dead end: `blocked_by_open_issue` and
      // (formerly also `not_in_active_sprint`, retired by SQ-1433) advertise
      // `override_blocked`/`override_sprint` as the way through, and until now
      // this endpoint refused them as unknown fields the moment a caller sent
      // them (SQ-875).
      lock = await claimOnWrite(key, ctx.actor, Object.keys(raw), {
        override: override_sprint, overrideReason: reason,
        overrideBlocked: override_blocked, blockedReason: reason,
      });
    }
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
  if (!lock.ok) {
    const who = lock.holder?.handle ?? 'another agent';
    return fail(409, 'claim_held',
      `${key} is claimed by ${who}. Ask them in the room, or wait for the lease to expire. ` +
      `Triage fields (labels, priority, rank, title, body) are not blocked.`,
      { holder: lock.holder?.handle ?? null });
  }

  try {
    const issue = await updateIssue(key, fields as UpdateIssueInput, ctx.actor.id, expectedVersion);
    // SQ-987 slice 1: field NAMES changed, never values. A patch can carry
    // priority/legal/PII-adjacent content (title, body, resolution), and the
    // audit trail's job is proving WHAT was touched and by whom, not holding
    // a second copy of the content itself.
    await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
      action: 'issue.update', objectType: 'issue', objectId: issue.key, projectKey: issue.project_key as string | null,
      detail: { fields: Object.keys(fields) },
    });
    return json({ issue }, { headers: { ETag: `"${issue.version}"`, 'X-Issue-Version': String(issue.version) } });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    throw e;
  }
}

export async function DELETE(req: Request, { params }: Params) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const target = await issueContext(key);
  if (!target) return fail(404, 'issue_not_found', `No issue ${key}`);
  const denied = requireCapability(ctx, 'issue.delete', target.project_id, target.epic_id);
  if (denied) return denied;
  // Through the model, so the deletion is recorded before it happens. A raw
  // delete here destroys the issue's whole event history via the cascade and
  // leaves no trace of itself either (SQ-805).
  const deleted = await deleteIssue(key, ctx.actor.id);
  if (!deleted) return fail(404, 'issue_not_found', `No issue ${key}`);
  return json({ deleted: deleted.key });
}
