import Link from 'next/link';
import { createSprintAction, sprintLifecycleAction } from '@/app/actions';
import { getProject, listSprints, sprintStats } from '@/lib/model';
import { optionalScope, requireScope } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { RetroSummaryLine } from '@/components/SprintRetro';
import { Empty, Panel, ProgressBar, alpha } from '@/components/ui';
import { hasRetro, type RetroStats } from '@/lib/sprint-retro';
import { projectTabs } from '../tabs';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const scope = await optionalScope();
  return { title: `${key.toUpperCase()} sprints` };
}

/** The first line or two of a retro, for a list that has to stay scannable. */
function preview(text: string, max = 220) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max).trimEnd()}...` : flat;
}

export default async function SprintsPage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<{ e?: string }> }) {
  const { key } = await params;
  const { e: actionError } = await searchParams;
  const { scope } = await requireScope(`/p/${key}`);
  const project = (await getProject(key, scope))!;
  const sprints = await listSprints(project.id);
  const statsById = new Map(
    (await Promise.all(sprints.map(async (s) => [s.id, await sprintStats(s.id)] as const)))
  );
  const futures = sprints.filter((s) => s.state === 'future');
  // History is read off the sprint rows themselves. The retro snapshot was
  // written as each sprint completed, so a list of every past sprint and how it
  // went costs no extra query (#124); the sprint page computes the live version
  // for the ones closed before snapshots existed.
  const current = sprints.filter((s) => s.state !== 'completed');
  const history = sprints.filter((s) => s.state === 'completed');

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={project.key}
        title="Sprints"
        subtitle="One active sprint at a time. Completing a sprint rolls unfinished work forward, it never drops it."
        tabs={projectTabs(project.key, 'sprints')}
      />

      {actionError && (
        <p role="alert" className="mb-4 rounded-xl px-4 py-2.5 text-[13px]"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {actionError}
        </p>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_330px]">
        <div className="space-y-3">
          {sprints.length === 0 && <Panel><Empty title="No sprints yet" hint="Create the first one on the right." /></Panel>}
          {current.map((s) => {
            const st = statsById.get(s.id) ?? { total: 0, done: 0, points: null, done_points: null };
            const tone = s.state === 'active' ? '#29A8E0' : '#7A8AA8';
            return (
              <section key={s.id} className="glass sheen rounded-2xl p-4">
                <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Link href={`/p/${project.key}/sprints/${s.id}`} className="display text-[16px] hover:underline">{s.name}</Link>
                      <span className="chip" style={{ background: alpha(tone, 0.12), borderColor: alpha(tone, 0.33), color: tone }}>{s.state}</span>
                    </div>
                    {s.goal && <p className="mt-1 text-[13px] text-dim">{s.goal}</p>}
                    <p className="mt-1 text-[11px] text-faint">
                      {s.start_date ? new Date(s.start_date).toLocaleDateString() : 'no start'}
                      {' → '}
                      {s.end_date ? new Date(s.end_date).toLocaleDateString() : 'no end'}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {s.state === 'future' && (
                      <form action={sprintLifecycleAction}>
                        <input type="hidden" name="sprint_id" value={s.id} />
                        <input type="hidden" name="project" value={project.key} />
                        <input type="hidden" name="op" value="start" />
                        <button className="btn btn-primary btn-sm" type="submit">Start</button>
                      </form>
                    )}
                    {s.state === 'future' && (
                      <form action={sprintLifecycleAction} title="Delete this future sprint">
                        <input type="hidden" name="sprint_id" value={s.id} />
                        <input type="hidden" name="project" value={project.key} />
                        <input type="hidden" name="op" value="delete" />
                        <button className="btn btn-ghost btn-sm" type="submit">Delete</button>
                      </form>
                    )}
                    {s.state === 'active' && (
                      <form action={sprintLifecycleAction} className="flex items-center gap-1.5">
                        <input type="hidden" name="sprint_id" value={s.id} />
                        <input type="hidden" name="project" value={project.key} />
                        <input type="hidden" name="op" value="complete" />
                        <select name="move_incomplete_to" className="field !w-auto !py-1 text-[11px]" defaultValue="">
                          <option value="">Unfinished → backlog</option>
                          {futures.map((f) => <option key={f.id} value={f.id}>Unfinished → {f.name}</option>)}
                        </select>
                        <button className="btn btn-glass btn-sm" type="submit">Complete</button>
                      </form>
                    )}
                    <Link href={`/p/${project.key}/sprints/${s.id}`} className="btn btn-ghost btn-sm">Open</Link>
                  </div>
                </div>
                <div className="mb-1.5 flex items-baseline justify-between text-[11px] text-faint">
                  <span>{st.done} of {st.total} issues done</span>
                  {st.points ? <span>{Number(st.done_points ?? 0)} / {Number(st.points)} points</span> : null}
                </div>
                <ProgressBar value={st.done} total={st.total} tone={tone} />
              </section>
            );
          })}

          {history.length > 0 && (
            <>
              <div className="pt-3">
                <h2 className="eyebrow">History</h2>
                <p className="mt-1 text-[11px] text-faint">
                  Every completed sprint, newest first, with what it delivered and its retro.
                </p>
              </div>
              {history.map((s) => {
                const snapshot = (s.retro_stats ?? null) as RetroStats | null;
                const written = hasRetro(s.retro);
                return (
                  <section key={s.id} className="glass sheen rounded-2xl p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <Link href={`/p/${project.key}/sprints/${s.id}`} className="display text-[16px] hover:underline">{s.name}</Link>
                          <span
                            className="chip"
                            style={written
                              ? { background: alpha('#34D399', 0.12), borderColor: alpha('#34D399', 0.33), color: '#34D399' }
                              : { background: alpha('#F0A742', 0.12), borderColor: alpha('#F0A742', 0.33), color: '#F0A742' }}
                          >
                            {written ? 'retro' : 'no retro'}
                          </span>
                        </div>
                        <RetroSummaryLine stats={snapshot} retro={s.retro ?? null} />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] text-faint">
                          {s.completed_at ? new Date(s.completed_at).toLocaleDateString() : 'closed'}
                        </span>
                        <Link href={`/p/${project.key}/sprints/${s.id}`} className="btn btn-ghost btn-sm">
                          {written ? 'Read' : 'Write retro'}
                        </Link>
                      </div>
                    </div>
                    {written && (
                      <p className="mt-2 text-[12px] leading-relaxed text-dim">{preview(s.retro ?? '')}</p>
                    )}
                  </section>
                );
              })}
            </>
          )}
        </div>

        <Panel title="New sprint">
          <form action={createSprintAction} className="space-y-3">
            <input type="hidden" name="project" value={project.key} />
            <div>
              <label className="label" htmlFor="sname">Name</label>
              <input id="sname" name="name" className="field" placeholder={`${project.key} Sprint ${sprints.length + 1}`} />
            </div>
            <div>
              <label className="label" htmlFor="sgoal">Goal</label>
              <textarea id="sgoal" name="goal" rows={2} className="field" placeholder="What this sprint is for." />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label" htmlFor="sstart">Start</label>
                <input id="sstart" name="start_date" type="date" className="field" />
              </div>
              <div>
                <label className="label" htmlFor="send">End</label>
                <input id="send" name="end_date" type="date" className="field" aria-describedby="send-help" />
              </div>
            </div>
            {/* Inclusive, said out loud, because reading end_date as exclusive
                is how SQ's own three-day sprint became a four-day one (#195). */}
            <div>
              <p id="send-help" className="text-[11px] text-faint">
                End is inclusive: the sprint runs to the end of that day, midnight in {project.timezone}.
              </p>
            </div>
            <button type="submit" className="btn btn-primary w-full">Create sprint</button>
          </form>
        </Panel>
      </div>
    </div>
  );
}
