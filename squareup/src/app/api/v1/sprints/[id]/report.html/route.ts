import { fail, guard, html, isResponse } from '@/lib/api';
import { sprintReportData } from '@/lib/model';
import { renderSprintReport } from '@/lib/sprint-report';
import { publicBase } from '@/lib/urls';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The sprint report as HTML (#414, SQ-1812). The same document is the email
 * scripts/sprint-report-mail.py sends when a sprint closes, so the page and the
 * email cannot disagree: the sender fetches this URL and mails what it gets.
 *
 * Any sprint state renders, so a running sprint can be previewed; only a
 * completed one is ever mailed, which POST /report-sent enforces.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const data = await sprintReportData(id, publicBase(req));
  if (!data) return fail(404, 'sprint_not_found', 'No such sprint.');
  return html(renderSprintReport(data));
}
