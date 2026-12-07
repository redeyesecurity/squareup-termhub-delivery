import { q, q1 } from './db';
import { pruneWebhookEvents } from './webhook-retention';
import { logger } from './logger';
import { caverRefFor } from './caver-sync';
import { updateIssue, getIssueById } from './model';
import { normalizeCaverUpdate, planCaseUpdate, type NormalizedUpdate } from './caver-update';

/**
 * Caver state changes in: the apply half (#246; part of SQ-992 / SQ-982).
 *
 * The decisions are in caver-update.ts. This side records the delivery, dedupes
 * a redelivery on Caver's delivery id, finds the case the update is about, and
 * applies the plan as the `caver` actor: the status move and resolution through
 * updateIssue (so the events, watchers and version bump are the same ones a
 * person's move gets), the verdict label and the comment as direct rows.
 *
 * Loop guard: updateIssue's post-commit hook syncs a case move back to Caver
 * (#245). A move authored by the caver actor IS Caver's state, so the hook skips
 * it (model.ts); the comment is written as a row, not through the comments
 * route, for the same reason. Caver's side skips echoing a case-tool write in
 * the other direction (caver-go #4309), so a close in either place lands in both
 * exactly once.
 */

const PROVIDER = 'caver';

export interface CaverUpdateReceipt {
  event: string;
  normalized: boolean;
  applied: boolean;
  deduped: boolean;
  caseKey: string | null;
  status: string | null;
  reason: string | null;
}

async function mark(id: string | undefined, result: string, appliedTo?: string): Promise<void> {
  if (!id) return;
  if (appliedTo) await q(`update squareup.webhook_events set result = $2, applied_to = $3 where id = $1`, [id, result, appliedTo]);
  else await q(`update squareup.webhook_events set result = $2 where id = $1`, [id, result]);
}

/**
 * The case an update is about. The external_ref is the join key; the case key
 * Caver sent is checked against it rather than trusted on its own, so a stale
 * or mistyped key on Caver's side cannot move somebody else's case.
 */
async function findCase(u: NormalizedUpdate): Promise<{ id: string; key: string; project_id: string; status_name: string; status_category: string; external_url: string | null } | null> {
  const ref = caverRefFor(u.id);
  const rows = await q<{ id: string; key: string; project_id: string; status_name: string; status_category: string; external_url: string | null }>(
    `select i.id, i.key, i.project_id, s.name as status_name, s.category as status_category, i.external_url
       from squareup.issues i join squareup.statuses s on s.id = i.status_id
      where i.external_ref = $1 order by i.created_at desc limit 5`, [ref]);
  if (rows.length === 0) return null;
  if (u.caseKey) {
    const hit = rows.find((r) => r.key.toUpperCase() === u.caseKey);
    if (hit) return hit;
  }
  return rows[0];
}

export async function receiveCaverUpdate(payload: Record<string, unknown>, deliveryId: string | null): Promise<CaverUpdateReceipt> {
  const u = normalizeCaverUpdate(payload);
  const event = u ? `case_update.${u.object}` : 'case_update.unrecognized';
  const dedupe = deliveryId?.trim() || null;
  const stored = await q1<{ id: string }>(
    `insert into squareup.webhook_events (provider, event, delivery_id, payload) values ($1,$2,$3,$4) returning id`,
    [PROVIDER, event, dedupe, payload]);
  void pruneWebhookEvents();
  const out = (over: Partial<CaverUpdateReceipt>): CaverUpdateReceipt => ({
    event, normalized: Boolean(u), applied: false, deduped: false, caseKey: null, status: null, reason: null, ...over,
  });

  if (!u) {
    await mark(stored?.id, 'unrecognized case_update');
    return out({ reason: 'unrecognized' });
  }

  if (dedupe) {
    const prior = await q1<{ id: string }>(
      `select id from squareup.webhook_events
        where provider = $1 and delivery_id = $2 and id <> $3 and result like 'applied%'
        order by received_at desc limit 1`,
      [PROVIDER, dedupe, stored?.id ?? '00000000-0000-0000-0000-000000000000']);
    if (prior) {
      await mark(stored?.id, `deduped, already applied (${dedupe})`);
      return out({ deduped: true, reason: 'deduped' });
    }
  }

  const issue = await findCase(u);
  if (!issue) {
    await mark(stored?.id, `no case linked to ${caverRefFor(u.id)}`);
    return out({ reason: 'no_case' });
  }

  const actor = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = 'caver' limit 1`);
  if (!actor) {
    logger.error('caver.update_no_actor', 'caver case_update has no caver actor to act as (migration 027)', {});
    await mark(stored?.id, 'no caver actor', issue.id);
    return out({ caseKey: issue.key, reason: 'no_actor' });
  }

  // Deep link (#248): a direct SQL update, not through updateIssue, since
  // updateIssue is what runs the transition/assign sync back to Caver and a
  // link-only write is not a move Caver needs told about (loop guard stays the
  // same shape as the status/label writes below). Only when Caver sent a link
  // and the case does not already carry that exact one, so a redelivery is a
  // no-op write rather than a churny one.
  if (u.caverUrl && u.caverUrl !== issue.external_url) {
    await q(`update squareup.issues set external_url = $2 where id = $1`, [issue.id, u.caverUrl]);
  }

  const statuses = await q<{ name: string; category: string }>(
    `select name, category from squareup.statuses where project_id = $1 order by position, name`, [issue.project_id]);
  const ownerIsActor = u.change.owner
    ? Boolean(await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = lower($1) and active limit 1`, [u.change.owner]))
    : false;
  const plan = planCaseUpdate(u, { statusName: issue.status_name, statusCategory: issue.status_category, statuses, ownerIsActor });

  const patch: Record<string, unknown> = {};
  if (plan.status) patch.status = plan.status;
  if (plan.resolution !== null) patch.resolution = plan.resolution;
  if (plan.assignee !== null) patch.assignee = plan.assignee === '' ? null : plan.assignee;
  let moved = false;
  if (Object.keys(patch).length > 0) {
    try {
      // `mirror`: Caver reporting a close it already made is not an agent
      // deciding one, so the close_case lock lets it through (SQ-1518).
      await updateIssue(issue.key, patch, actor.id, undefined, { mirror: true });
      moved = true;
    } catch (err) {
      // The comment still lands: a case that cannot move still records that Caver moved on.
      logger.error('caver.update_move_failed', `case_update could not move ${issue.key}: ${(err as Error).message}`,
        { case: issue.key, patch: Object.keys(patch) });
    }
  }

  if (plan.label) {
    const label = await q1<{ id: string }>(
      `insert into squareup.labels (project_id, name) values ($1, $2) on conflict do nothing returning id`, [issue.project_id, plan.label])
      ?? await q1<{ id: string }>(
        `select id from squareup.labels where lower(name) = lower($1) and (project_id = $2 or project_id is null) limit 1`, [plan.label, issue.project_id]);
    if (label) await q(`insert into squareup.issue_labels (issue_id, label_id) values ($1,$2) on conflict do nothing`, [issue.id, label.id]);
  }

  await q(`insert into squareup.comments (issue_id, author_id, body_markdown) values ($1,$2,$3)`, [issue.id, actor.id, plan.comment]);

  const after = moved ? await getIssueById(issue.id) : null;
  const status = after ? String(after.status_name) : issue.status_name;
  const note = `applied to ${issue.key}${plan.status ? `, ${issue.status_name} -> ${status}` : ''}${plan.resolution ? ` (${plan.resolution})` : ''}`;
  await mark(stored?.id, note, issue.id);
  logger.info('caver.update_applied', `caver case_update applied to ${issue.key}`,
    { case: issue.key, object: u.object, moved, status, label: plan.label, delivery: dedupe });
  return out({ applied: true, caseKey: issue.key, status });
}
