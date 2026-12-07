/**
 * Which sprints belong on a page about today (#88).
 *
 * Pure, and in its own file rather than beside the query in perspective.ts,
 * because perspective.ts imports the database layer and so cannot be loaded by
 * a plain node check script. Same split as sprint-progress.ts and vcs-refs.ts:
 * the half worth testing has no imports at all.
 *
 * The rule:
 *
 * 1. FUTURE SPRINTS ARE NOT SHOWN. Queued work has not started, so it moves no
 *    number and answers no question a shift-handoff page is asking. Three
 *    queued sprints sitting beside today's made the panel look busy while
 *    saying nothing.
 * 2. EVERY ACTIVE SPRINT IS TODAY'S. A sprint belongs to a project, so more
 *    than one can be running at once, and each is somebody's day.
 * 3. EXACTLY ONE PREVIOUS PER PROJECT, the highest seq that is not running.
 *    Ordered by seq rather than by name: names are dates now, and a date string
 *    sorts fine until somebody renames a sprint to something else, at which
 *    point the ordering silently goes wrong. seq is the field that means order.
 *
 * "Previous" is chosen by seq and NOT by a completed-in-the-last-N-days window.
 * A window hides the case that matters most, a sprint nobody ever closed out,
 * because it never gets a completion date to fall inside the window.
 *
 * Note that a sprint's STATE and its WORK are different questions. Completing a
 * sprint takes a `move_incomplete_to`, so a sprint can be marked completed with
 * items still unfinished. The state says it was closed out, the counts say how
 * much actually got done, and conflating them reports a half-finished sprint as
 * a success.
 */

/** The shape this needs from a sprint row. `SprintLine` satisfies it. */
export interface SprintSelectionInput {
  sprint_id: string;
  seq: number;
  state: 'active' | 'future' | 'completed';
  project_key: string;
  total: number;
  done: number;
}

export interface SprintSelection<T> {
  /** Every running sprint, in the order given. */
  running: T[];
  /** At most one finished sprint per project, most recent first. */
  previous: T[];
}

/**
 * Split sprint rows into what is running now and the one before it.
 *
 * The query already narrows the fetch, so this normally receives exactly what
 * it returns. It applies the rule anyway rather than trusting the caller: this
 * function is the contract the panel renders against, so a future query change
 * that lets an extra row through cannot quietly put a stale sprint on screen.
 */
export function selectSprints<T extends SprintSelectionInput>(lines: readonly T[]): SprintSelection<T> {
  const running: T[] = [];
  const best = new Map<string, T>();

  for (const line of lines) {
    if (line.state === 'active') {
      running.push(line);
      continue;
    }
    // Future sprints are dropped here as well as in SQL. The panel must not be
    // one query edit away from showing queued work again.
    if (line.state === 'future') continue;

    const held = best.get(line.project_key);
    if (!held || line.seq > held.seq) best.set(line.project_key, line);
  }

  const previous = [...best.values()].sort(
    (a, b) => b.seq - a.seq || a.project_key.localeCompare(b.project_key)
  );
  return { running, previous };
}

export type SprintOutcome = 'all done' | 'left over' | 'empty';

/**
 * What a finished sprint actually achieved, as distinct from having been closed.
 *
 * Returns `left over` when a sprint was completed with issues still open, which
 * is a normal outcome (the incomplete ones move to the next sprint) and the one
 * worth seeing on a handoff page.
 */
export function sprintOutcome(line: Pick<SprintSelectionInput, 'total' | 'done'>): SprintOutcome {
  if (line.total <= 0) return 'empty';
  return line.done >= line.total ? 'all done' : 'left over';
}
