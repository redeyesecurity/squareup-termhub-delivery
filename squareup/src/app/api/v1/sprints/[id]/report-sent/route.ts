import { fail, guard, isResponse, json } from '@/lib/api';
import { q1 } from '@/lib/db';
import { claimSprintReportSend, logEvent, releaseSprintReportSend, sprintReportData } from '@/lib/model';
import { reportSubject } from '@/lib/sprint-report';
import { publicBase } from '@/lib/urls';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Take the once-only right to email a sprint's report (#414, SQ-1812).
 *
 * The sender calls this BEFORE it sends. 200 means send it, 409
 * `report_already_sent` means somebody already did and it must not, 409
 * `sprint_not_completed` means there is nothing to report yet. A compare-and-set
 * on `report_sent_at`, so two senders racing on one sprint produce one email.
 * The response carries the subject line so the sender does not invent its own.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const claim = await claimSprintReportSend(id);
  if (claim === 'not_found') return fail(404, 'sprint_not_found', 'No such sprint.');
  if (claim === 'not_completed') return fail(409, 'sprint_not_completed', 'Only a completed sprint has a report to send.');
  if (claim === 'already_sent') {
    const row = await q1<{ report_sent_at: string }>(`select report_sent_at from squareup.sprints where id = $1`, [id]);
    return fail(409, 'report_already_sent', 'This sprint\'s report was already sent. It is never sent twice.',
      { report_sent_at: row?.report_sent_at ?? null });
  }
  const sprint = await q1<{ project_id: string | null; seq: number; report_sent_at: string }>(
    `select project_id, seq, report_sent_at from squareup.sprints where id = $1`, [id]);
  await logEvent({ project_id: sprint?.project_id ?? null, actor_id: ctx.actor.id, kind: 'sprint.report_sent', to_value: String(sprint?.seq ?? '') });
  const data = await sprintReportData(id, publicBase(req));
  return json({ sent_at: sprint?.report_sent_at ?? null, subject: data ? reportSubject(data) : null });
}

/**
 * Give the stamp back after a send that failed, so the retry is not refused.
 * Only within fifteen minutes of taking it; after that the report is taken to
 * have gone out and this answers 409, because un-stamping it would send twice.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  if (!(await releaseSprintReportSend(id))) {
    return fail(409, 'report_stamp_not_releasable', 'Nothing to release: the report was never stamped, or was stamped more than fifteen minutes ago.');
  }
  const sprint = await q1<{ project_id: string | null; seq: number }>(`select project_id, seq from squareup.sprints where id = $1`, [id]);
  await logEvent({ project_id: sprint?.project_id ?? null, actor_id: ctx.actor.id, kind: 'sprint.report_send_released', to_value: String(sprint?.seq ?? '') });
  return json({ released: id });
}
