import { body, fail, guard, isResponse, issueContext, json, requireCapability } from '@/lib/api';
import { echoHumanReply, handBackAfterHumanAnswer, handOffFromComment } from '@/lib/echo';
import { q, q1 } from '@/lib/db';
import { logger } from '@/lib/logger';
import { materializeCommentLinks } from '@/lib/comment-code-links';
import { addComment, logEvent, renewClaimOnComment, updateIssue } from '@/lib/model';
import { caverDetectionOf } from '@/lib/caver-sync-plan';
import { resolutionFor } from '@/lib/caver-update';
import { commandEcho, parseCaverCommand, planCaverCommand, type CaverCommand } from '@/lib/caver-commands';
import { closeCaseRefusal } from '@/lib/consequential-action';
import { auditCtx, recordAudit } from '@/lib/audit';
import { currentRequestId } from '@/lib/logger';
import { lineageRecord, parseLineage } from '@/lib/lineage';
import { startsWithDoneEvidence } from '@/lib/done-requirement';
import { moveToInReview } from '@/lib/in-review-move';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A comment whose first line is a command acts on the linked notable or
 * incident directly (#249), instead of only mirroring the comment as a note
 * (the plain behaviour #245 already ships, still used for a comment that is
 * not a command -- see the POST handler). The command's own PATCH/POST already
 * carries a note built from the comment, so the plain mirror is skipped for a
 * command: never both, or the notable's thread narrates the same action twice.
 *
 * A `/close` also moves the SquareUP case to Done, acting as the commenting
 * actor (not the `caver` actor, so it reads as a person or agent closing it,
 * the way a plain drag-to-Done would). updateIssue's own post-commit hook then
 * PATCHes Caver a second time with the same disposition (model.ts): fine, it
 * is idempotent, and the reason the CaverCall in caver-commands.ts fires first
 * and separately is so the echo reflects the command's own outcome rather than
 * waiting on a transition sync that a command with no matching status would
 * never trigger at all (/reopen, /ack, /assign move nothing in SquareUP).
 */
async function applyCaverCommand(opts: {
  detectionId: string;
  command: CaverCommand;
  issue: { id: string; key: string; project_id: string };
  commentId: string;
  actorHandle: string;
  actorId: string;
}): Promise<void> {
  const { detectionId, command, issue, commentId, actorHandle, actorId } = opts;
  const { runCaverSync } = await import('@/lib/caver-sync');
  const calls = planCaverCommand(command, { detectionId, issueKey: issue.key, actorHandle, commentId });
  const result = await runCaverSync(calls);
  const text = commandEcho(command, { detectionId, result });

  const caverActor = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = 'caver' limit 1`);
  if (caverActor) {
    await q(`insert into squareup.comments (issue_id, author_id, body_markdown) values ($1,$2,$3)`,
      [issue.id, caverActor.id, text]).catch((err: Error) => {
        logger.error('caver.command_echo_failed', `could not post the command echo on ${issue.key}: ${err.message}`, { case: issue.key });
      });
  } else {
    logger.error('caver.command_no_actor', 'caver command has no caver actor to echo as (migration 027)', { case: issue.key });
  }

  if (command.verb !== 'close') return;
  // The first Done-category status, preferring one actually named Done or
  // Closed, same choice caver-update.ts's firstStatus makes for the other
  // direction, kept local here since that helper is not exported.
  const done = await q1<{ name: string }>(
    `select name from squareup.statuses where project_id = $1 and category = 'done'
       order by case lower(name) when 'done' then 0 when 'closed' then 1 else 2 end, position
      limit 1`, [issue.project_id]);
  if (!done) return;
  await updateIssue(issue.key, { status: done.name, resolution: resolutionFor(command.verdict) }, actorId).catch((err: Error) => {
    logger.error('caver.command_close_move_failed', `/close could not move ${issue.key} to ${done.name}: ${err.message}`, { case: issue.key });
  });
}

async function ticketToInReview(issue: { id: string; key: string; project_id: string }, commentId: string, actorId: string) {
  const current = await q1<{ name: string; category: string; project_id: string }>(
    `select s.name, s.category, i.project_id from squareup.issues i
       join squareup.statuses s on s.id = i.status_id where i.id = $1`, [issue.id]);
  if (!current) return;
  await moveToInReview(
    { q, q1, logEvent, warn: (c, m, x) => logger.warn(c, m, x) }, issue, current,
    'done-evidence posted', { by: 'done-evidence-comment', comment_id: commentId }, actorId);
}

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  // Through issueContext, so a comment list keeps answering against a
  // ticket's old key after a move (#285): it already falls through
  // issue_key_aliases, the same lookup GET /issues/{key} and POST here use.
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const comments = await q(
    `select c.*, a.handle, a.display_name, a.kind as actor_kind, a.avatar_hue
       from squareup.comments c
       join squareup.actors a on a.id = c.author_id
      where c.issue_id = $1 order by c.created_at`, [issue.id]);
  return json({ comments });
}

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const { body: text, body_markdown, lineage: rawLineage } = await body<{ body?: string; body_markdown?: string; lineage?: unknown }>(req);
  const md = body_markdown ?? text;
  if (!md?.trim()) return fail(400, 'invalid_request', '`body` is required.');
  // SQ-1516: what produced this comment, declared by the writer and bound to
  // the stored bytes. Validated before anything is written, so a malformed
  // lineage refuses the comment rather than storing it without one.
  const parsedLineage = parseLineage(rawLineage, ctx.actor.kind);
  if (!parsedLineage.ok) return fail(400, parsedLineage.code, parsedLineage.message);
  const lineage = lineageRecord(parsedLineage, md);

  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const denied = requireCapability(ctx, 'issue.comment', issue.project_id, issue.epic_id);
  if (denied) return denied;

  // A `/close` on a case is close_case (SQ-1518). It closes the notable IN
  // CAVER before SquareUP moves anything, so updateIssue's own lock would come
  // too late for that half: an agent's /close is refused here, before the
  // comment is written and before Caver is called. Not-done-yet is assumed for
  // the from-side: a /close on a case already done changes nothing anyway.
  const detectionId = caverDetectionOf(issue.external_ref);
  const command = detectionId ? parseCaverCommand(md) : null;
  if (command?.verb === 'close') {
    const refused = closeCaseRefusal({
      actorKind: ctx.actor.kind, isCase: true, fromCategory: 'todo', toCategory: 'done', issueKey: issue.key,
    });
    if (refused) return fail(403, refused.code, refused.message);
  }

  const comment = await addComment({
    issueId: issue.id, projectId: issue.project_id, actorId: ctx.actor.id, md, payload: { ...lineage },
  });
  // The audit row is what makes the lineage a signed claim: its detail is
  // inside the hash chain, so lineage_digest cannot be rewritten afterwards.
  await recordAudit(auditCtx(req, ctx.actor, { requestId: currentRequestId() }), {
    action: 'comment.create', objectType: 'comment', objectId: String((comment as { id: string }).id),
    detail: { issue_key: issue.key, ...lineage },
  });
  // A note on a Caver case is a note on its notable (#245), unless the first
  // line is a command (#249): a command acts on Caver directly and supplies
  // its own note, so the plain mirror below is skipped for it (applyCaverCommand
  // above explains why). Never throws into this write either way.
  const commentId = String((comment as { id: string }).id);
  if (detectionId && command) {
    await applyCaverCommand({
      detectionId, command, commentId,
      issue: { id: issue.id, key: issue.key, project_id: issue.project_id },
      actorHandle: ctx.actor.handle, actorId: ctx.actor.id,
    }).catch((err: Error) => {
      logger.error('caver.command_failed', `caver command on ${issue.key} threw: ${err.message}`, { case: issue.key });
    });
  } else if (detectionId) {
    const { syncToCaver } = await import('@/lib/caver-sync');
    void syncToCaver({
      kind: 'comment', issueKey: issue.key, externalRef: issue.external_ref,
      issueUrl: `${(process.env.SQUAREUP_PUBLIC_URL ?? 'https://squareup.etairos.ai').replace(/\/+$/, '')}/t/${issue.key}`,
      commentId, text: md, actorHandle: ctx.actor.handle,
    });
  }
  // SQ #235: a note that names the GitHub change (a github URL, `owner/repo#N`)
  // becomes a code_link, so the reference surfaces in the development panel and
  // does not live only as prose. Detached from the write on purpose: a linkage
  // hiccup must not fail an otherwise good comment.
  const code_links_added = await materializeCommentLinks(
    issue.id, issue.project_id, md, ctx.actor.id).catch(() => [] as string[]);
  // SQ-348: a progress note renews the holder's lease. This is the half that
  // makes the four-hour cap safe: an agent that is working says so and keeps the
  // ticket, one that has gone quiet loses it on schedule. No-op for anyone who
  // is not the holder, so a watcher cannot extend someone else's claim.
  const lease_renewed_until = await renewClaimOnComment(issue.id, ctx.actor.id).catch(() => null);
  // SQ-1723: finished work leaves Open the moment its evidence is posted, so
  // `GET /issues?status=Open` stops advertising it. In Review only: the claim
  // is untouched and the sidecar still verifies and closes. Never fails the
  // comment, which is already stored.
  if (startsWithDoneEvidence(md)) {
    await ticketToInReview(issue, commentId, ctx.actor.id).catch((err: Error) => {
      logger.error('evidence.move_failed', `could not move ${issue.key} to In Review: ${err.message}`, { case: issue.key });
    });
  }
  const handOff = handOffFromComment(md);
  if (handOff) await updateIssue(key, { team: handOff }, ctx.actor.id).catch(() => null);
  const echoed = await echoHumanReply({ issueId: issue.id, actorId: ctx.actor.id, kind: 'comment', excerpt: md });

  // Runs AFTER the echo on purpose. The echo reads the team from the row, and
  // the line we want here is the one for a ticket still sitting with a person,
  // "answered: ... Take it back and continue". Flipping the team first would
  // make it say "up for grabs" instead and lose the fact that an agent was
  // already on it.
  const handBack = handOff ? null : handBackAfterHumanAnswer(ctx.actor.kind, issue.team_key, md);
  const handedBack = handBack
    ? await updateIssue(key, { team: handBack }, ctx.actor.id).then(() => true).catch(() => false)
    : false;

  return json({ comment, echoed, handed_back: handedBack, lease_renewed_until, code_links_added, lineage }, 201);
}
