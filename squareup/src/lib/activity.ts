import { q } from './db';
import { projectIdList, type Scope } from './access';
import {
  buildActivitySeries,
  type ActivityEvent,
  type ActivitySeries,
  type StatusCategory,
  type StatusCategoryOf,
} from './activity-series';

/**
 * The database half of the Perspective activity chart (#252).
 *
 * activity-series.ts is pure and knows nothing of SQL; everything here does is
 * turn scope and filters into rows for it to read. Kept out of model.ts, which
 * is already 1800 lines, and named to match: activity.ts beside
 * activity-series.ts the way sprint-progress.ts sits beside sprint-analytics.ts.
 *
 * `project` here is the project KEY (`SQ`), not its id, matching every other
 * Perspective loader (`workflowShare`, `waitStages`, ...) so the page does not
 * need an extra round trip to resolve one. `sprintId` is the id: sprints carry
 * no short key a URL would want to use.
 */

export interface ActivityFilter {
  project?: string;
  sprintId?: string;
  days: number;
}

/** Raw `squareup.events` rows, scoped and windowed, as activity-series.ts wants them. */
export async function activityEvents(scope: Scope, filter: ActivityFilter): Promise<ActivityEvent[]> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return [];

  const params: unknown[] = [filter.days];
  let clauses = '';
  if (filter.project) { params.push(filter.project); clauses += ` and upper(p.key) = upper($${params.length})`; }
  if (filter.sprintId) { params.push(filter.sprintId); clauses += ` and i.sprint_id = $${params.length}`; }
  if (visible !== null) { params.push(visible); clauses += ` and i.project_id = any($${params.length}::uuid[])`; }

  const rows = await q<{ kind: string; field: string | null; from_value: string | null; to_value: string | null; created_at: string }>(
    `select e.kind, e.field, e.from_value, e.to_value, e.created_at
       from squareup.events e
       join squareup.issues i on i.id = e.issue_id
       join squareup.projects p on p.id = i.project_id
      where e.created_at >= now() - ($1::int * interval '1 day')
        ${clauses}
      order by e.created_at`,
    params
  );
  return rows.map((r) => ({
    kind: r.kind, field: r.field, from: r.from_value, to: r.to_value, at: r.created_at,
  }));
}

/**
 * A status name -> category lookup for the project(s) in view, "Waiting: X"
 * names folded into `waiting` the way gate-stage.ts's WAITING_STAGES names
 * them: the `statuses.category` check constraint only knows
 * todo/in_progress/done (db/001_init.sql), so `waiting` is layered on here
 * rather than trusted from the column.
 *
 * Built from the actual rows in scope rather than a fixed map, because two
 * projects are free to name a status differently for the same category, and a
 * hardcoded list drifts from the table the first time somebody renames one.
 */
export async function statusCategoryMap(scope: Scope, project?: string): Promise<StatusCategoryOf> {
  const visible = projectIdList(scope);
  if (visible !== null && !visible.length) return () => 'unknown';

  const params: unknown[] = [];
  let where = '';
  if (project) { params.push(project); where = `where upper(p.key) = upper($${params.length})`; }
  if (visible !== null) {
    params.push(visible);
    where += `${where ? ' and' : 'where'} s.project_id = any($${params.length}::uuid[])`;
  }

  const rows = await q<{ name: string; category: string }>(
    `select s.name, s.category
       from squareup.statuses s
       join squareup.projects p on p.id = s.project_id
       ${where}`,
    params
  );

  const byName = new Map<string, StatusCategory>();
  for (const r of rows) {
    const name = r.name.trim().toLowerCase();
    const waiting = name.startsWith('waiting');
    const category = (r.category as StatusCategory | undefined) ?? 'unknown';
    // Two differently-scoped statuses sharing a name is rare and last-write-wins
    // here; this map is a best-effort read across whatever is in view, not a
    // per-project lookup, because the events it categorises may span projects.
    byName.set(name, waiting ? 'waiting' : category);
  }
  return (name: string) => byName.get(name.trim().toLowerCase()) ?? 'unknown';
}

/** The full activity series for Perspective: fetch, categorise, build. One call for the page. */
export async function perspectiveActivity(scope: Scope, filter: ActivityFilter): Promise<ActivitySeries> {
  const [events, categoryOf] = await Promise.all([
    activityEvents(scope, filter),
    statusCategoryMap(scope, filter.project),
  ]);
  return buildActivitySeries(events, { days: filter.days, categoryOf });
}
