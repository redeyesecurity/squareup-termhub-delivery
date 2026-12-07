import { q, q1 } from './db';
import { logger } from './logger';
import { createIssue, logEvent } from './model';
import { moveToInReview } from './in-review-move';
import { type VcsRef } from './vcs-refs';
import { resolveTickets } from './vcs-link';
import {
  ISSUE_EVENT, PROJECT_MAP_ENV, type IntakePlan, type RepoProject,
  factsOf, parseProjectMap, planIssueIntake,
} from './issue-intake';
import { type NormalizedDelivery } from './webhook-adapters';

/**
 * A forge issue opened in a work repo becomes its SquareUP ticket: the apply
 * half (SQ-1410, #326).
 *
 * The decisions are in issue-intake.ts. This side finds the ticket that
 * already tracks the issue, files one through `createIssue` when nothing does,
 * and writes the close/reopen comment. It is called from webhook-receiver.ts
 * AFTER the three existing match paths, deliberately: if the issue's own text
 * claims a SquareUP key, that path has already attached a code link to it by
 * the time we look, so the lookup below finds that ticket and we do not file a
 * second one for work somebody is already tracking.
 *
 * It follows the same rules as the rest of the receivers. A ticket is opened
 * through `createIssue`, never a hand-rolled insert, so the self-correcting
 * number allocation (SQ-811), the done-requirement note (#321), the
 * `issue.created` event and the watcher row are the ones every other create
 * gets. It never throws: a delivery that cannot file a ticket must not take
 * down the PR and CI handling that shares the request, so a failure is logged
 * and reported, not raised.
 *
 * It does NOT close a ticket, ever, whatever the forge did. Closing is
 * done-evidence and the sidecar's job (#321, #325), and a webhook that closed
 * tickets would be the one thing able to close one nobody reviewed. A closed
 * forge issue moves its ticket to In Review and asks for final notes instead
 * (SQ-1415).
 */

export interface IntakeResult {
  /** The tickets this delivery touched, for `webhook_events.applied_to`. */
  applied: string[];
  /** What happened, in a line, for `webhook_events.result`. */
  note: string;
  /** The ticket key when one was filed this delivery, else null. */
  created: string | null;
}

const NOTHING: IntakeResult = { applied: [], note: '', created: null };

/**
 * The mapping, parsed and with anything unparseable said out loud.
 *
 * `parseProjectMap` drops a malformed entry rather than throwing, so one typo
 * cannot take intake down for the repos written correctly. The count is
 * compared here because a dropped entry is otherwise indistinguishable from a
 * repo nobody configured, and that is a day of issues filed nowhere.
 */
function projectMap(raw: string | undefined): RepoProject[] {
  const map = parseProjectMap(raw);
  const entries = (raw ?? '').split(/[,;\n]/).filter((e) => e.trim()).length;
  if (entries !== map.length) {
    logger.warn('intake.map_entry_dropped',
      `${PROJECT_MAP_ENV} has ${entries} entr(ies) and ${map.length} parsed; each must read owner/repo=PROJECT`,
      { entries, parsed: map.length });
  }
  return map;
}

/**
 * The ticket that already tracks this forge issue, if any.
 *
 * Four ways a ticket can already be the answer, and all four are live data
 * rather than hypotheticals, which is why none of them can be skipped:
 *
 *  - `issues.external_ref`, which is what this module writes, so it is how a
 *    REDELIVERY of the same `opened` finds the ticket it filed last time.
 *  - `issues.external_url`, the deep link (#248), which the 52 tickets
 *    pm-atlas_57 imported by hand carry.
 *  - a code link somebody or something already attached to the issue.
 *  - the body convention (`GitHub: caver-go#3346`, `Mirrors caver-go#3346`),
 *    which is what the CAVER mirrors use and what makes an agent's
 *    hand-written ticket count as already tracking it.
 *
 * The first, third and fourth are exactly what `resolveTickets` already does
 * for PR linkage, so they are not reimplemented here. `external_url` is the
 * one it does not read, because for its purposes a deep link is not a mirror
 * claim; for ours it is the hand-import's own join key.
 *
 * `implemented`/`closes` are false because this is a LOOKUP: those flags
 * describe what a PR's prose claimed about a reference and they do not
 * participate in matching.
 */
async function trackingTicket(ref: string, url: string | null): Promise<{ id: string; key: string } | null> {
  const [repoFullName, n] = ref.split('#');
  const vcsRef: VcsRef = {
    repoFullName,
    repoShortName: repoFullName.split('/').pop() ?? repoFullName,
    number: Number(n),
    implemented: false,
    closes: false,
    ref,
    issueUrl: url ?? '',
  };
  if (url) {
    const byUrl = await q1<{ id: string; key: string }>(
      `select id, key from squareup.issues where external_url = $1 order by created_at limit 1`, [url]);
    if (byUrl) return byUrl;
  }
  const resolved = await resolveTickets([vcsRef]);
  if (!resolved.length) return null;
  // More than one ticket can answer for an issue (a hand import plus a mirror,
  // say). The oldest wins, so a redelivery keeps landing on the same ticket
  // rather than alternating between them.
  const row = await q1<{ id: string; key: string }>(
    `select id, key from squareup.issues where id = any($1::uuid[]) order by created_at limit 1`,
    [resolved.map((r) => r.issue_id)]);
  return row ?? null;
}

/**
 * The actor a filed ticket is reported by, per forge.
 *
 * `createIssue` takes a real actorId and a webhook route carries no
 * credential, so the forge is an actor here the same way Caver is (migration
 * 027, SQ-992): a system source is an operator like any other on this fleet.
 * Resolved by provider rather than fixed to `github`, so the attribution stays
 * true after the move the adapter split exists for; a forge with no actor row
 * yet is reported as such rather than filed under the wrong name.
 */
async function forgeActorId(provider: string): Promise<string | null> {
  const row = await q1<{ id: string }>(
    `select id from squareup.actors where lower(handle) = lower($1) limit 1`, [provider]);
  return row?.id ?? null;
}

/** File the ticket for an issue nothing tracks yet. */
async function fileTicket(
  delivery: NormalizedDelivery, plan: Extract<IntakePlan, { kind: 'create' }>,
): Promise<IntakeResult> {
  const actorId = await forgeActorId(delivery.provider);
  if (!actorId) {
    logger.error('intake.no_actor',
      `${delivery.provider} issue intake has no ${delivery.provider} actor to file as (db/039_forge_actor.sql)`,
      { provider: delivery.provider, ref: plan.ref });
    return { ...NOTHING, note: `no ${delivery.provider} actor to file as` };
  }
  try {
    const issue = await createIssue({
      project: plan.project,
      type: 'task',
      title: plan.title,
      body_markdown: plan.body,
      labels: plan.labels,
      // The join key every later delivery for this issue matches on, and the
      // column vcs-link.ts calls authoritative and found empty in practice.
      external_ref: plan.ref,
      // The clickable half of it (#248), and what the hand-imported tickets
      // already carry.
      external_url: plan.url,
      // No sprint and no assignee on purpose. An intake ticket is untriaged,
      // and the rules' work-the-active-sprint keeps it out of a worker's hands
      // until the PM pulls it in, which is the review this flow needs and the
      // one 1,253 unfiled issues never got.
    }, actorId);
    await logEvent({
      issue_id: issue.id, project_id: issue.project_id, kind: 'vcs.issue_intake',
      field: delivery.event, to_value: plan.url,
      payload: {
        repo: delivery.repoFullName, provider: delivery.provider,
        ref: plan.ref, action: delivery.action, project: plan.project,
      },
    }).catch(() => {});
    logger.info('intake.filed', `${plan.ref} filed as ${issue.key}`,
      { provider: delivery.provider, ref: plan.ref, issue: issue.key, project: plan.project });
    return { applied: [issue.id], note: `filed ${issue.key} for ${plan.ref}`, created: issue.key };
  } catch (err) {
    // A project key in the setting that does not exist, a status lookup that
    // found nothing, a database hiccup. Reported rather than raised: the same
    // request may still have a PR or a check to apply.
    logger.error('intake.file_failed',
      `could not file a ticket in ${plan.project} for ${plan.ref}: ${(err as Error).message}`,
      { provider: delivery.provider, ref: plan.ref, project: plan.project });
    return { ...NOTHING, note: `could not file ${plan.ref} in ${plan.project}` };
  }
}

/** Record a close or a reopen on the ticket that tracks the issue. */
async function recordChange(
  delivery: NormalizedDelivery, plan: Extract<IntakePlan, { kind: 'comment' }>,
  ticket: { id: string; key: string },
): Promise<IntakeResult> {
  const actorId = await forgeActorId(delivery.provider);
  if (!actorId) {
    logger.error('intake.no_actor',
      `${delivery.provider} issue intake has no ${delivery.provider} actor to comment as (db/039_forge_actor.sql)`,
      { provider: delivery.provider, ref: plan.ref });
    return { ...NOTHING, note: `no ${delivery.provider} actor to comment as` };
  }
  const current = await q1<{ category: string; name: string; project_id: string }>(
    `select s.category, s.name, i.project_id
       from squareup.issues i join squareup.statuses s on s.id = i.status_id
      where i.id = $1`, [ticket.id]);
  if (plan.onlyWhileOpen && current?.category === 'done') {
    return { applied: [ticket.id], note: `${ticket.key} is already done, close not restated`, created: null };
  }

  // Dedupe on the comment's own text, which carries the forge's timestamp for
  // the change and nothing of ours. A redelivery of the same close therefore
  // produces the identical body and lands nowhere; a genuine second close
  // carries a different `closed_at` and is recorded. This is the whole reason
  // the plan reads the payload's clock instead of the server's.
  const prior = await q1<{ id: string }>(
    `select id from squareup.comments where issue_id = $1 and body_markdown = $2 limit 1`,
    [ticket.id, plan.body]);
  if (prior) {
    return { applied: [ticket.id], note: `already recorded on ${ticket.key}`, created: null };
  }

  await q(`insert into squareup.comments (issue_id, author_id, body_markdown) values ($1,$2,$3)`,
    [ticket.id, actorId, plan.body]);
  if (plan.asksForNotes && current) {
    await askForCloseNotes(delivery, plan, ticket, current);
  }
  logger.info('intake.change_recorded', `${plan.ref} ${delivery.action} recorded on ${ticket.key}`,
    { provider: delivery.provider, ref: plan.ref, issue: ticket.key, action: delivery.action });
  return { applied: [ticket.id], note: `${delivery.action} recorded on ${ticket.key}`, created: null };
}

/**
 * Move a ticket whose forge issue closed to In Review, never to Done (SQ-1415).
 * The move itself is shared with the [done-evidence] comment (SQ-1723).
 */
async function askForCloseNotes(
  delivery: NormalizedDelivery, plan: Extract<IntakePlan, { kind: 'comment' }>,
  ticket: { id: string; key: string }, current: { name: string; category: string; project_id: string },
) {
  await moveToInReview(
    { q, q1, logEvent, warn: (c, m, x) => logger.warn(c, m, x) }, ticket, current,
    'forge issue closed, final notes owed',
    { by: `${delivery.provider}-webhook`, url: plan.url, ref: plan.ref });
}

/**
 * Apply an `issues` delivery. Returns what it touched and why, and never
 * throws.
 *
 * The mapping is read per delivery rather than cached at module load, so
 * adding a repo is a setting change and a restart, not a deploy.
 */
export async function intakeIssue(delivery: NormalizedDelivery): Promise<IntakeResult> {
  // Cheapest gate first, and silent: every PR, push and check delivery reaches
  // here too, and "not an issues event" on each of their webhook_events rows
  // would be noise in the one column that records what a delivery DID.
  if (delivery.event !== ISSUE_EVENT) return NOTHING;
  const raw = process.env[PROJECT_MAP_ENV];
  const map = projectMap(raw);
  const plan = planIssueIntake(factsOf(delivery), map);
  if (plan.kind === 'ignore') {
    // Only worth a line when the delivery WAS an issue event somebody meant to
    // route: an unmapped repo is the one failure here that looks exactly like
    // nothing happening, on both ends.
    if (delivery.event === ISSUE_EVENT && !map.length) {
      logger.warn('intake.unconfigured',
        `an ${ISSUE_EVENT} delivery arrived and ${PROJECT_MAP_ENV} maps no repository, so no ticket was filed`,
        { repo: delivery.repoFullName, action: delivery.action });
    }
    return { ...NOTHING, note: plan.why };
  }

  const ticket = await trackingTicket(plan.ref, plan.url);
  if (plan.kind === 'comment') {
    if (!ticket) return { ...NOTHING, note: `no ticket tracks ${plan.ref}` };
    return recordChange(delivery, plan, ticket);
  }
  if (ticket) {
    // Idempotent per repo+issue: a redelivery, or a ticket an agent already
    // filed by hand, is not doubled.
    return { applied: [ticket.id], note: `${plan.ref} is already tracked by ${ticket.key}`, created: null };
  }
  return fileTicket(delivery, plan);
}
