import Link from 'next/link';
import { notFound } from 'next/navigation';
import { moveIssueAction, sprintLifecycleAction, updateSprintAction } from '@/app/actions';
import { q1 } from '@/lib/db';
import { toDateInputValue } from '@/lib/date-input';
import { getProject, listIssues, listSprints, sprintActivity, sprintBurndown, sprintRetroStats, sprintStats } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { SprintBurndown } from '@/components/SprintBurndown';
import { RetroEditor, RetroStatsPanel } from '@/components/SprintRetro';
import { Panel, ProgressBar, Stat } from '@/components/ui';
import { Breakdown, HumanVsAgent, SprintHealth, WhoWorked } from '@/components/SprintPulse';
import { ExportPage } from '@/components/ExportPage';
import { retroSubstance } from '@/lib/sprint-retro';
import { activityByKind, byStatus, byType, contributors, pace, pointsByKind } from '@/lib/sprint-analytics';
import type { Sprint } from '@/lib/types';

export const dynamic = 'force-dynamic';

export default async function SprintDetail({
  params, searchParams,
}: { params: Promise<{ key: string; id: string }>; searchParams: Promise<{ e?: string }> }) {
  const { key, id } = await params;
  const { e: actionError } = await searchParams;
  const { scope } = await requireScope(`/p/${key}`);
  const project = (await getProject(key, scope))!;
  const sprint = await q1<Sprint>(`select * from squareup.sprints where id = $1 and project_id = $2`, [id, project.id]);
  if (!sprint) notFound();

  const [issues, stats, all, retro, burndown, activity] = await Promise.all([
    listIssues({ scope,  project: project.key, sprint: sprint.id, order: 'rank', limit: 500 }),
    sprintStats(sprint.id),
    listSprints(project.id),
    // Stored snapshot when the sprint was completed after #124 shipped,
    // computed from the board otherwise. The panel says which one it is showing.
    sprintRetroStats(sprint),
    // Read back out of the event stream every time, because that is the only
    // copy there is: no burndown is stored anywhere (SQ-11).
    sprintBurndown(sprint.id),
    sprintActivity(sprint.id),
  ]);
  const retroAuthor = sprint.retro_author_id
    ? (await q1<{ display_name: string }>(`select display_name from squareup.actors where id = $1`, [sprint.retro_author_id]))?.display_name ?? null
    : null;
  const futures = all.filter((s) => s.state === 'future' && s.id !== sprint.id);
  const otherOpenSprints = all.filter((s) => s.state !== 'completed' && s.id !== sprint.id);
  const open = issues.filter((i) => i.status_category !== 'done');
  const done = issues.filter((i) => i.status_category === 'done');
  // What the Complete button will be told (#414, SQ-1812), said before it is
  // pressed rather than only after.
  const retroCheck = retroSubstance(sprint.retro);
  const tone = sprint.state === 'active' ? '#29A8E0' : sprint.state === 'completed' ? '#34D399' : '#7A8AA8';

  const people = contributors(activity);
  const activitySplit = activityByKind(activity);
  const pointsSplit = pointsByKind(issues, activity);
  const types = byType(issues);
  const statuses = byStatus(issues);
  // Fed the burndown window's RESOLVED edges, not the raw date columns (#195,
  // SQ-1422). The window has already applied the project's timezone and
  // end_date's inclusive end-of-day reading, so the panel and the chart beside
  // it agree on when the sprint ends. Date.parse of a bare '2026-09-09' is
  // midnight UTC at the start of the last day, which read as zero days left for
  // the whole of a day the team still had. Null when there is no sprint to draw,
  // which is the same "no dates, no deadline" case pace() already renders as a
  // dash.
  const sprintPace = pace(issues, burndown?.startedAt ?? null, burndown?.endsAt ?? null, Date.now());

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={`${project.key} · sprint ${sprint.seq}`}
        title={sprint.name}
        subtitle={sprint.goal}
        actions={
          <>
            <Link href={`/p/${project.key}/board?sprint=${sprint.id}`} className="btn btn-glass">Board</Link>
            <ExportPage />
            {sprint.state === 'completed' && (
              <a href={`/api/v1/sprints/${sprint.id}/report.html`} className="btn btn-glass" target="_blank" rel="noreferrer">Report</a>
            )}
            <a href="#edit-sprint" className="btn btn-glass">Edit</a>
            {sprint.state === 'future' && (
              <form action={sprintLifecycleAction}>
                <input type="hidden" name="sprint_id" value={sprint.id} />
                <input type="hidden" name="project" value={project.key} />
                <input type="hidden" name="op" value="start" />
                <button className="btn btn-primary" type="submit">Start sprint</button>
              </form>
            )}
            {sprint.state === 'future' && (
              <form action={sprintLifecycleAction} title="Delete this future sprint">
                <input type="hidden" name="sprint_id" value={sprint.id} />
                <input type="hidden" name="project" value={project.key} />
                <input type="hidden" name="op" value="delete" />
                <button className="btn btn-ghost" type="submit">Delete</button>
              </form>
            )}
            {sprint.state === 'active' && (
              <form action={sprintLifecycleAction} className="flex items-center gap-1.5">
                <input type="hidden" name="sprint_id" value={sprint.id} />
                <input type="hidden" name="project" value={project.key} />
                <input type="hidden" name="op" value="complete" />
                <select name="move_incomplete_to" className="field !w-auto !py-1.5 text-[12px]" defaultValue="">
                  <option value="">Unfinished → backlog</option>
                  {futures.map((f) => <option key={f.id} value={f.id}>Unfinished → {f.name}</option>)}
                </select>
                <button className="btn btn-primary" type="submit">Complete sprint</button>
              </form>
            )}
          </>
        }
      />

      {actionError && (
        <p className="mb-4 rounded-xl px-4 py-2.5 text-[13px]"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {actionError}
        </p>
      )}
      {sprint.state === 'active' && !retroCheck.ok && !actionError && (
        <p className="mb-4 rounded-xl px-4 py-2.5 text-[13px] text-dim" style={{ border: '1px solid rgb(var(--hairline) / var(--hairline-a))' }}>
          Completing this sprint needs a retro first. {retroCheck.detail} <a href="#retro" className="underline">Write it below</a>.
        </p>
      )}

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Issues" value={stats?.total ?? 0} />
        <Stat label="Done" value={stats?.done ?? 0} tone="rgb(var(--tone-good))" />
        <Stat label="Points" value={stats?.points ? Number(stats.points) : 0} />
        <Stat label="State" value={<span style={{ color: tone }}>{sprint.state}</span>} />
      </div>

      <div className="mb-5"><ProgressBar value={stats?.done ?? 0} total={stats?.total ?? 0} tone={tone} /></div>

      <div id="edit-sprint" className="mb-5">
        <Panel title="Edit sprint">
          <form action={updateSprintAction} className="grid gap-3 sm:grid-cols-2">
            <input type="hidden" name="sprint_id" value={sprint.id} />
            <input type="hidden" name="project" value={project.key} />
            <div className="sm:col-span-2">
              <label className="label">Name</label>
              <input name="name" defaultValue={sprint.name} className="field text-[13px]" />
            </div>
            <div className="sm:col-span-2">
              <label className="label">Goal</label>
              <input name="goal" defaultValue={sprint.goal ?? ''} placeholder="What this sprint is for" className="field text-[13px]" />
            </div>
            <div>
              <label className="label">Start</label>
              <input name="start_date" type="date" defaultValue={toDateInputValue(sprint.start_date)} className="field text-[13px]" />
            </div>
            <div>
              <label className="label">End</label>
              <input
                name="end_date" type="date" defaultValue={toDateInputValue(sprint.end_date)}
                className="field text-[13px]"
                aria-describedby="end-date-help"
              />
              {/* The field name settles nothing and both readings are
                  reasonable, so the form says which one this is (#195). */}
              <p id="end-date-help" className="mt-1 text-[11px] text-faint">
                Inclusive: the sprint runs to the end of this day, midnight in {project.timezone}.
              </p>
            </div>
            <div className="sm:col-span-2">
              <button type="submit" className="btn btn-primary btn-sm">Save sprint</button>
            </div>
          </form>
        </Panel>
      </div>

      {burndown && <div className="mb-5"><SprintBurndown burndown={burndown} /></div>}

      {/* The pulse: sprint health at a glance, above the detail lists, which
          stay exactly as they were (#180). */}
      <div className="mb-5"><SprintHealth pace={sprintPace} /></div>
      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <WhoWorked people={people} />
        <HumanVsAgent activity={activitySplit} points={pointsSplit} />
      </div>
      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <Breakdown title="What kind of work" slices={types} unitLabel="issues" />
        <Breakdown title="Where it is sitting" slices={statuses} unitLabel="issues" />
      </div>

      <div id="retro" className="mb-5 grid gap-5 lg:grid-cols-2">
        <RetroStatsPanel stats={retro.stats} source={retro.source} state={sprint.state} />
        <RetroEditor
          sprintId={sprint.id}
          projectKey={project.key}
          retro={sprint.retro ?? null}
          updatedAt={sprint.retro_updated_at ?? null}
          author={retroAuthor}
          state={sprint.state}
        />
      </div>

      <div className="space-y-5">
        <Panel title={`Open (${open.length})`} pad={false}>
          {open.length === 0 ? (
            <IssueList issues={[]} empty="Nothing open in this sprint." />
          ) : (
            <div>
              {open.map((i) => (
                <div key={i.id} className="flex items-center gap-2 border-b hairline last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <IssueList issues={[i]} />
                  </div>
                  <form action={moveIssueAction} className="shrink-0 pr-3">
                    <input type="hidden" name="key" value={i.key} />
                    <select name="sprint_id" className="field !w-auto !py-1 text-[11px]" defaultValue="">
                      <option value="">Move to backlog</option>
                      {otherOpenSprints.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                    <button type="submit" className="btn btn-glass btn-sm ml-1.5">Go</button>
                  </form>
                </div>
              ))}
            </div>
          )}
        </Panel>
        <Panel title={`Done (${done.length})`} pad={false}>
          <IssueList issues={done} empty="Nothing completed yet." />
        </Panel>
      </div>
    </div>
  );
}
