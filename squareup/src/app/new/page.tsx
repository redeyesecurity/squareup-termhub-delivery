import { assigneeChoices } from '@/lib/integration-actors';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { createIssueAction } from '@/app/actions';
import { q } from '@/lib/db';
import { getProject, listProjects, listSprints, projectStatuses } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { Panel, TypeGlyph } from '@/components/ui';
import { ISSUE_TYPES, PRIORITIES, type IssueType } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'New issue' };

export default async function NewIssuePage({
  searchParams,
}: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { scope } = await requireScope('/new');
  const sp = await searchParams;
  const projects = await listProjects(scope);
  if (!projects.length) redirect('/projects');

  const selectedKey = (sp.project ?? projects[0].key).toUpperCase();
  const project = (await getProject(selectedKey, scope)) ?? projects[0];
  const [statuses, sprints, epics, actors, teams] = await Promise.all([
    projectStatuses(project.id),
    listSprints(project.id),
    q<{ key: string; title: string }>(
      `select key, title from squareup.issues where project_id = $1 and type = 'epic' order by number desc limit 50`, [project.id]),
    q<{ handle: string; display_name: string; kind: string }>(
      `select handle, display_name, kind from squareup.actors where active order by kind, lower(handle)`),
    q<{ key: string; name: string }>(`select key, name from squareup.teams order by lower(name)`),
  ]);
  const activeSprint = sprints.find((s) => s.state === 'active');

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={project.key}
        title="New issue"
        subtitle="Everything here is also one POST to /api/v1/issues."
        actions={<Link href={`/p/${project.key}`} className="btn btn-glass">Back to project</Link>}
      />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <Panel>
          <form action={createIssueAction} className="space-y-4">
            <input type="hidden" name="project" value={project.key} />

            <div className="grid gap-3 sm:grid-cols-[130px_1fr]">
              <div>
                <label className="label" htmlFor="type">Type</label>
                <select id="type" name="type" className="field" defaultValue={sp.type ?? 'task'}>
                  {ISSUE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="title">Title</label>
                <input id="title" name="title" required autoFocus className="field" placeholder="What needs doing" defaultValue={sp.title ?? ''} />
              </div>
            </div>

            <div>
              <label className="label" htmlFor="body">Description</label>
              <textarea id="body" name="body_markdown" rows={12} className="field mono text-[12.5px]"
                placeholder={'Markdown.\n\n- checklists with - [ ]\n- reference other tickets as ' + project.key + '-3\n- mention people and agents with @handle'} />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="label" htmlFor="priority">Priority</label>
                <select id="priority" name="priority" className="field" defaultValue={sp.priority ?? 'medium'}>
                  {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="status">Status</label>
                <select id="status" name="status" className="field" defaultValue={statuses[0]?.name}>
                  {statuses.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="points">Story points</label>
                <input id="points" name="story_points" type="number" step="0.5" min="0" className="field" placeholder="3" />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="label" htmlFor="assignee">Assignee</label>
                <select id="assignee" name="assignee" className="field" defaultValue={sp.assignee ?? ''}>
                  <option value="">Unassigned</option>
                  {assigneeChoices(actors, null).map((a) => <option key={a.handle} value={a.handle}>{a.display_name} ({a.kind})</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="team">Team</label>
                <select id="team" name="team" className="field" defaultValue="">
                  <option value="">No team</option>
                  {teams.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="sprint">Sprint</label>
                <select id="sprint" name="sprint_id" className="field" defaultValue={sp.sprint_id ?? activeSprint?.id ?? ''}>
                  <option value="">Backlog</option>
                  {sprints.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.state})</option>)}
                </select>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="label" htmlFor="epic">Epic</label>
                <select id="epic" name="epic" className="field" defaultValue={sp.epic ?? ''}>
                  <option value="">None</option>
                  {epics.map((e) => <option key={e.key} value={e.key}>{e.key} {e.title.slice(0, 40)}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="parent">Parent</label>
                <input id="parent" name="parent" className="field mono" placeholder={`${project.key}-12`} defaultValue={sp.parent ?? ''} />
              </div>
              <div>
                <label className="label" htmlFor="due">Due date</label>
                <input id="due" name="due_date" type="date" className="field" />
              </div>
            </div>

            <div>
              <label className="label" htmlFor="labels">Labels</label>
              <input id="labels" name="labels" className="field" placeholder="security, bids, ingest" />
              <p className="mt-1 text-[11px] text-faint">Comma separated. New labels are created on the fly.</p>
            </div>

            <button type="submit" className="btn btn-primary w-full">Create issue</button>
          </form>
        </Panel>

        <div className="space-y-4">
          <Panel title="Project">
            <div className="space-y-1">
              {projects.map((p) => (
                <Link key={p.key} href={`/new?project=${p.key}`} className="navlink" data-active={p.key === project.key}>
                  <span className="mono flex h-5 w-5 items-center justify-center rounded text-[9px] font-bold"
                    style={{ background: `hsl(${p.hue} 70% 55% / 0.22)`, color: `hsl(${p.hue} 80% 70%)` }}>
                    {p.key.slice(0, 2)}
                  </span>
                  <span className="truncate">{p.name}</span>
                </Link>
              ))}
            </div>
          </Panel>

          <Panel title="Types">
            <div className="space-y-2">
              {(['epic', 'story', 'task', 'bug', 'subtask'] as IssueType[]).map((t) => (
                <div key={t} className="flex items-start gap-2.5">
                  <TypeGlyph type={t} size={17} />
                  <div>
                    <p className="text-[12.5px] font-medium capitalize">{t}</p>
                    <p className="text-[11px] leading-snug text-faint">
                      {t === 'epic' ? 'A body of work other issues hang under.'
                        : t === 'story' ? 'User-facing outcome, usually pointed.'
                          : t === 'task' ? 'A unit of work. The default.'
                            : t === 'bug' ? 'Something behaving wrong.'
                              : 'A slice of a parent issue.'}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
