import { fail, guard, isResponse, json } from '@/lib/api';
import { q, q1 } from '@/lib/db';
import { logEvent } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** One active sprint per project: starting this one closes that question. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const sprint = await q1<{ id: string; project_id: string | null; seq: number }>(`select * from squareup.sprints where id = $1`, [id]);
  if (!sprint) return fail(404, 'sprint_not_found', 'No such sprint.');
  // One active sprint per project: starting this one closes that question for
  // its project. An org sprint (#270) has no project and coexists with the
  // per-project sprints, so it closes none of them.
  if (sprint.project_id !== null) {
    await q(`update squareup.sprints set state = 'future' where project_id = $1 and state = 'active' and id <> $2`, [sprint.project_id, id]);
  }
  const started = await q1(
    `update squareup.sprints
        set state = 'active', start_date = coalesce(start_date, current_date)
      where id = $1 returning *`, [id]);
  await logEvent({ project_id: sprint.project_id, actor_id: ctx.actor.id, kind: 'sprint.started', to_value: String(sprint.seq) });
  return json({ sprint: started });
}
