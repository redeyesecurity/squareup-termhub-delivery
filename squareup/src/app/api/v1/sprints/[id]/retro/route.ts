import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q1 } from '@/lib/db';
import { logEvent, setSprintRetro, sprintRetroStats } from '@/lib/model';
import { RETRO_PROMPT } from '@/lib/sprint-retro';
import type { Sprint } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** How much retro text is worth storing. Longer than an issue body is a document. */
const MAX_RETRO = 20000;

interface SprintRow extends Sprint {
  retro: string | null;
  retro_stats: unknown;
  retro_updated_at: string | null;
  retro_author_id: string | null;
}

async function load(id: string) {
  return q1<SprintRow>(`select * from squareup.sprints where id = $1`, [id]);
}

/**
 * The retrospective for one sprint: the written half and the derived half in
 * one response (#124).
 *
 * `source` says which numbers these are. `stored` is the snapshot taken as the
 * sprint completed, before its unfinished work was moved out, and it is the
 * record. `live` is computed now, which is what a running sprint has and what a
 * sprint completed before this shipped falls back to.
 *
 * `prompt` ships the three questions with the data so a client does not have to
 * carry its own copy of them.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const sprint = await load(id);
  if (!sprint) return fail(404, 'sprint_not_found', 'No such sprint.');

  const { stats, source } = await sprintRetroStats(sprint);
  const author = sprint.retro_author_id
    ? await q1<{ handle: string; display_name: string }>(
        `select handle, display_name from squareup.actors where id = $1`, [sprint.retro_author_id])
    : null;

  return json({
    sprint: { id: sprint.id, name: sprint.name, seq: sprint.seq, state: sprint.state, completed_at: sprint.completed_at },
    retro: sprint.retro,
    retro_updated_at: sprint.retro_updated_at,
    author,
    stats,
    source,
    prompt: RETRO_PROMPT,
  });
}

/**
 * Write the retro. Allowed in any sprint state, on purpose.
 *
 * A lesson is learned on the morning it happens, not at the moment somebody
 * gets round to closing the sprint, so an active sprint takes a retro. Nothing
 * is frozen after completion either: a retro that cannot be corrected once
 * somebody re-reads it is a retro that stays wrong.
 *
 * An empty body clears the retro rather than storing whitespace, so the page,
 * the API and the missing-retro nudge all agree on what "no retro" means.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const patch = await body<{ retro?: string | null }>(req);
  if (!('retro' in patch)) return fail(400, 'invalid_request', 'Body needs a `retro` field. Send null or "" to clear it.');
  if (typeof patch.retro === 'string' && patch.retro.length > MAX_RETRO) {
    return fail(413, 'retro_too_long', `A retro is capped at ${MAX_RETRO} characters. Link the detail from the sprint instead.`);
  }

  const before = await load(id);
  if (!before) return fail(404, 'sprint_not_found', 'No such sprint.');
  const sprint = await setSprintRetro(id, patch.retro ?? null, ctx.actor.id);
  await logEvent({
    project_id: before.project_id, actor_id: ctx.actor.id,
    kind: sprint?.retro ? 'sprint.retro_written' : 'sprint.retro_cleared',
    to_value: String(before.seq),
  });
  return json({ sprint });
}
