import { q, q1 } from './db';
import { pruneWebhookEvents } from './webhook-retention';
import { logger } from './logger';
import { caverRefFor } from './caver-sync';
import { createIssue } from './model';
import {
  normalizeCaverAlert, alertLine, routeAlert, casePriority, caseTitle, caseBody,
  DEFAULT_ALERT_POLICY, type AlertPolicy, type NormalizedAlert,
} from './caver-alert';

/**
 * Caver alerts in: the apply half (SQ-992, part of SQ-982).
 *
 * The pure decisions live in caver-alert.ts. This is the thin, database-backed
 * side: record the delivery, dedupe a redelivery, resolve the SOC room, post one
 * first-class line, and at high or critical open a case. It follows the rules the
 * rest of the codebase keeps. The webhook_events row is written BEFORE anything
 * is applied, the same as the VCS receiver, so a delivery Caver sent is on record
 * with its payload even when routing throws. A system line into a room is written
 * as echo.ts writes the board's replies (no presence touch), authored by the
 * `caver` actor (027_caver_actor.sql). And a case is opened through createIssue,
 * so the self-correcting number allocation and the issue.created event are the
 * same ones every other create gets, never a hand-rolled second copy.
 *
 * A comms plane must not drop a detection because a downstream stumbled: if case
 * creation fails, the alert still posts, and the case-open is logged as failed
 * rather than swallowed.
 */

const PROVIDER = 'caver';
const AUTHOR_LABEL = 'caver';

export interface CaverReceipt {
  event: string;
  normalized: boolean;
  posted: boolean;
  deduped: boolean;
  /** True when routing wanted a case and one could not be opened (or is unconfigured). */
  caseOwed: boolean;
  /** The case key when one was opened this delivery, else null. */
  caseKey: string | null;
  room: string | null;
  severity: string | null;
}

/** The SOC room and the case project are deployment settings, never hardcoded. */
function policyFromEnv(): AlertPolicy {
  const room = process.env.SQUAREUP_CAVER_SOC_ROOM?.trim();
  return room ? { ...DEFAULT_ALERT_POLICY, room } : DEFAULT_ALERT_POLICY;
}
const caseProject = (): string | null => process.env.SQUAREUP_CAVER_CASE_PROJECT?.trim() || null;

async function caverActorId(): Promise<string | null> {
  const row = await q1<{ id: string }>(`select id from squareup.actors where lower(handle) = 'caver' limit 1`);
  return row?.id ?? null;
}

async function mark(id: string | undefined, result: string, appliedTo?: string): Promise<void> {
  if (!id) return;
  if (appliedTo) await q(`update squareup.webhook_events set result = $2, applied_to = $3 where id = $1`, [id, result, appliedTo]);
  else await q(`update squareup.webhook_events set result = $2 where id = $1`, [id, result]);
}

function receipt(a: NormalizedAlert, over: Partial<CaverReceipt>): CaverReceipt {
  return {
    event: `detection.${a.severity}`, normalized: true, posted: false, deduped: false,
    caseOwed: false, caseKey: null, room: null, severity: a.severity, ...over,
  };
}

/**
 * Open a SOC case for a detection. Returns the case key/id, or null if it could
 * not (unconfigured project, no actor, or createIssue threw). Never throws: the
 * caller posts the alert either way.
 */
async function openCaseFor(alert: NormalizedAlert, actorId: string | null): Promise<{ id: string; key: string } | null> {
  const project = caseProject();
  if (!project || !actorId) return null;
  try {
    const issue = await createIssue({
      project,
      type: 'task',
      title: caseTitle(alert),
      body_markdown: caseBody(alert),
      priority: casePriority(alert.severity),
      labels: ['caver', 'detection', alert.severity],
      // The join key back to Caver (#245): the case can now close, reopen and
      // annotate its notable through Caver's case-tool API.
      external_ref: alert.detectionId ? caverRefFor(alert.detectionId) : null,
      // The clickable half of that join key (#248): the case view links
      // straight to the notable Caver named, when the detection carried one.
      external_url: alert.url,
    }, actorId);
    return { id: issue.id, key: issue.key };
  } catch (err) {
    logger.error('caver.case_failed', `caver case-open failed in ${project}: ${(err as Error).message}`,
      { project, severity: alert.severity });
    return null;
  }
}

export async function receiveCaverAlert(
  payload: Record<string, unknown>,
  deliveryId: string | null,
): Promise<CaverReceipt> {
  const alert = normalizeCaverAlert(payload);
  const policy = policyFromEnv();
  const dedupe = alert?.dedupeKey ?? deliveryId;

  const stored = await q1<{ id: string }>(
    `insert into squareup.webhook_events (provider, event, delivery_id, payload) values ($1,$2,$3,$4) returning id`,
    [PROVIDER, alert ? `detection.${alert.severity}` : 'unrecognized', dedupe, payload]);

  void pruneWebhookEvents();

  if (!alert) {
    await mark(stored?.id, 'unrecognized payload, no detection');
    return { event: 'unrecognized', normalized: false, posted: false, deduped: false, caseOwed: false, caseKey: null, room: null, severity: null };
  }

  const routing = routeAlert(alert, policy);

  if (!routing.post) {
    await mark(stored?.id, `recorded, below post threshold (${alert.severity})`);
    return receipt(alert, { caseOwed: routing.openCase });
  }

  // Dedupe a redelivery: a prior caver delivery with the same dedupeKey that
  // already posted. The row just written is excluded by id.
  const prior = await q1<{ id: string }>(
    `select id from squareup.webhook_events
      where provider = $1 and delivery_id = $2 and id <> $3 and result like 'posted%'
      order by received_at desc limit 1`,
    [PROVIDER, alert.dedupeKey, stored?.id ?? '00000000-0000-0000-0000-000000000000']);
  if (prior) {
    await mark(stored?.id, `deduped, already posted (${alert.dedupeKey})`);
    return receipt(alert, { deduped: true, caseOwed: routing.openCase });
  }

  const room = await q1<{ id: string; key: string }>(
    `select id, key from squareup.chat_rooms where archived_at is null and lower(key) = lower($1) limit 1`,
    [policy.room]);
  if (!room) {
    logger.error('caver.room_missing', `caver alert has no room to post to: ${policy.room}`, { room: policy.room });
    await mark(stored?.id, `no room ${policy.room}`);
    return receipt(alert, { caseOwed: routing.openCase });
  }

  const actorId = await caverActorId();
  const opened = routing.openCase ? await openCaseFor(alert, actorId) : null;
  // Owed only when routing wanted a case and none was opened.
  const caseOwed = routing.openCase && !opened;

  const mention = routing.mention ? `${routing.mention} ` : '';
  // Naming the case key in the body links the line to the case via the issue
  // mirror, so the case carries its own opening line without a second write.
  const caseRef = opened ? ` (${opened.key})` : '';
  const body = `${mention}${alertLine(alert)}${caseRef}`;
  const mentions = routing.mention ? ['fleet'] : [];

  const msg = await q1<{ id: number }>(
    `insert into squareup.chat_messages (room_id, author_id, author_label, body_markdown, issue_id, mentions)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [room.id, actorId, actorId ? null : AUTHOR_LABEL, body, opened?.id ?? null, mentions]);

  const note = `posted to ${room.key} (${alert.severity})${opened ? `, case ${opened.key}` : caseOwed ? ', case owed' : ''}`;
  await mark(stored?.id, note, opened?.id);
  logger.info('caver.alert_posted', `caver alert posted to ${room.key}`,
    { severity: alert.severity, room: room.key, dedupe: alert.dedupeKey, case: opened?.key ?? null, case_owed: caseOwed });

  return receipt(alert, { posted: Boolean(msg), room: room.key, caseKey: opened?.key ?? null, caseOwed });
}
