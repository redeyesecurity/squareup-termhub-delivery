import { fail, guard, isResponse, issueContext, json } from '@/lib/api';
import { q } from '@/lib/db';
import { logEvent } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A row id as `GET .../code-links` returns it. Anything else is a 400, not a cast error. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Detach a code link (SQ-439).
 *
 * The path had GET and POST only, so a link attached by mistake, or pointing at
 * the wrong PR, was permanent through the API and needed somebody with database
 * access to remove. SQ-439 was reported by an agent that left two probe links on
 * a ticket it did not hold and could not clean them up.
 *
 * That last part is why this gates on a write key like POST does rather than on
 * `requireIssueWrite`: a link is attached by whoever is passing through, so the
 * cleanup has to be available to whoever is passing through. Tightening the two
 * together is a separate decision, and tightening only the delete would leave
 * exactly the litter this endpoint exists to remove.
 *
 * The delete is scoped to the issue in the path, not just the id, so the key is
 * load-bearing rather than decoration: a link on another ticket is a 404 here.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ key: string; id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { key, id } = await params;
  // `where id = $1` on a uuid column raises on a non-uuid string, which is the
  // same empty 500 this ticket is about, one column over.
  if (!UUID.test(id)) {
    return fail(400, 'invalid_request', `\`${id}\` is not a code link id. Use the \`id\` from GET /issues/${key}/code-links.`);
  }

  // Through issueContext, so a code link can still be detached against a
  // moved issue's old key (#287).
  const issue = await issueContext(key);
  if (!issue) return fail(404, 'issue_not_found', `No issue ${key}`);

  const gone = await q<{ id: string; url: string }>(
    `delete from squareup.code_links where id = $1 and issue_id = $2 returning id, url`, [id, issue.id]);
  if (!gone.length) return fail(404, 'code_link_not_found', `No code link ${id} on ${key}.`);

  await logEvent({
    issue_id: issue.id, project_id: issue.project_id, actor_id: ctx.actor.id,
    kind: 'issue.code_unlinked', from_value: gone[0].url,
  });
  return json({ deleted: gone[0].id, url: gone[0].url });
}
