import { fail, guard, isResponse, json } from '@/lib/api';
import { getIssue, issueChatMessages } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Chat about this ticket, as the ticket holds it (SQ-863).
 *
 * Reads `chat.message` events, not `chat_messages`. The room may age those
 * out; the event is the copy written at post time. A join would look identical
 * today and rot on day 31.
 */
export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { key } = await params;
  const issue = await getIssue(key, ctx.scope);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);
  const rows = await issueChatMessages(issue.id, 250);
  return json({
    messages: rows.map((r) => {
      const payload = (r.payload && typeof r.payload === 'object')
        ? r.payload as Record<string, unknown>
        : {};
      return {
        event_id: r.id,
        room: payload.room ?? null,
        message_id: payload.message_id ?? null,
        body_markdown: payload.body_markdown ?? '',
        created_at: payload.created_at ?? r.created_at,
        handle: r.handle,
        display_name: r.display_name,
        actor_kind: r.actor_kind,
        avatar_hue: r.avatar_hue,
      };
    }),
  });
}
