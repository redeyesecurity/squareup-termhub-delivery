import { fail, guard, isResponse, json } from '@/lib/api';
import { q1 } from '@/lib/db';
import { sprintBurndown } from '@/lib/model';
import type { Sprint } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * One sprint's burndown, reconstructed from the event stream (SQ-11).
 *
 * There is no burndown table and no snapshot column, deliberately. Every
 * transition and every move between sprints is already a row in
 * `squareup.events`, so this is a question asked of history rather than a
 * second copy of it that something has to keep current. It can also answer for
 * an instant that passed before anybody thought to ask, which no snapshot table
 * switched on today could.
 *
 * The response is the whole series, not a picture: `points` carries the
 * readings and the ideal line, `scope_changes` names the work that arrived or
 * left mid-sprint, and `forecast` says where the sprint lands at the rate it
 * has actually been going. A bid timeline is worked back from a due date, so
 * "at this rate, about six hours past the end" is the part that matters.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const { id } = await params;

  const sprint = await q1<Sprint>(
    `select id, name, seq, state, start_date, end_date, completed_at from squareup.sprints where id = $1`,
    [id]
  );
  if (!sprint) return fail(404, 'sprint_not_found', 'No such sprint.');

  const burndown = await sprintBurndown(id);
  if (!burndown) return fail(404, 'sprint_not_found', 'No such sprint.');

  return json({
    sprint: {
      id: sprint.id, name: sprint.name, seq: sprint.seq,
      state: sprint.state, completed_at: sprint.completed_at,
    },
    ...burndown,
    // Said out loud rather than left for a reader to discover from a line that
    // does not match the board. Estimates are not evented: `story_points` is
    // written straight onto the issue with no `from` and no `to`, so every
    // reading weighs a ticket at what it carries now.
    caveats: [
      'Every point weighs a ticket at the estimate it carries now. Re-pointing a ticket ' +
      'rewrites its history here rather than showing a step, because story points are not evented.',
      'A sprint completed before SQ-11 shipped has no rows for the work its closure moved out, ' +
      'so its last readings sit low.',
    ],
  });
}
