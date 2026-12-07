import { body, fail, guard, isResponse, json } from '@/lib/api';
import { q1 } from '@/lib/db';
import {
  computeSprintRetroStats, logEvent, logRetroGateOverride, moveUnfinishedOutOfSprint, sprintRetroGate, sprintStats,
  storeSprintRetroStats,
} from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Completing rolls unfinished work forward rather than dropping it: either into
 * a named sprint or back to the backlog. Nothing silently disappears.
 *
 * The retro snapshot is taken BEFORE the move, and that ordering is the whole
 * point of it (#124). Once the unfinished items are reparented, this sprint no
 * longer holds them, so committed-versus-completed and what carried over become
 * unanswerable: every completed sprint would read as having delivered
 * everything it held. Two lines of ordering are the difference between a retro
 * with numbers in it and a retro that flatters every sprint equally.
 *
 * The retro gate runs first (#414, SQ-1812): no retro, or one that fails the
 * substance check in src/lib/sprint-retro.ts, is refused 409 `retro_required`
 * and nothing is touched. An org admin from a signed-in human account may send
 * {"override_retro": true, "reason": "..."}; it is recorded as a
 * `sprint.retro_gate_overridden` event. An agent key has no way past it.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await guard(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const { id } = await params;
  const { move_incomplete_to, override_retro, reason } =
    await body<{ move_incomplete_to?: string | null; override_retro?: boolean; reason?: string }>(req);

  const sprint = await q1<{ id: string; project_id: string; seq: number; state: string }>(`select * from squareup.sprints where id = $1`, [id]);
  if (!sprint) return fail(404, 'sprint_not_found', 'No such sprint.');
  if (sprint.state === 'completed') return fail(409, 'sprint_already_completed', 'This sprint is already completed.');
  const gate = await sprintRetroGate(id, ctx.actor, override_retro === true ? String(reason ?? '') : null);
  if (!gate) return fail(404, 'sprint_not_found', 'No such sprint.');
  if (gate.kind === 'refuse') return fail(409, gate.code, gate.message, { gaps: gate.gaps });
  const stats = await sprintStats(id);

  // Where the unfinished work is about to go, by name, so the snapshot can say
  // "4 items carried to 2026-08-30" rather than naming a uuid a person then has
  // to look up. Null is the backlog, which is a real destination and not an
  // absence of one.
  const destination = move_incomplete_to
    ? (await q1<{ name: string }>(`select name from squareup.sprints where id = $1`, [move_incomplete_to]))?.name ?? null
    : null;
  const retro = await computeSprintRetroStats(id, destination);

  // The sprint is stamped closed BEFORE its unfinished work is moved, so the
  // `issue.sprint_changed` rows that move writes fall strictly after
  // `completed_at` (SQ-11). The burndown reads the sprint up to that instant,
  // and bookkeeping done as the sprint shut must not land inside the window and
  // read as a dozen tickets leaving in its last second.
  const done = await q1(`update squareup.sprints set state = 'completed', completed_at = now(),
                          end_date = coalesce(end_date, current_date) where id = $1 returning *`, [id]);
  const moved = await moveUnfinishedOutOfSprint(id, move_incomplete_to ?? null, ctx.actor.id);

  await storeSprintRetroStats(id, retro);
  if (gate.kind === 'override') await logRetroGateOverride(sprint, ctx.actor.id, gate);
  await logEvent({
    project_id: sprint.project_id, actor_id: ctx.actor.id, kind: 'sprint.completed',
    to_value: String(sprint.seq),
    payload: { carried_over: moved.length, stats, retro_stats: retro },
  });
  return json({ sprint: done, stats, retro_stats: retro, carried_over: moved });
}
