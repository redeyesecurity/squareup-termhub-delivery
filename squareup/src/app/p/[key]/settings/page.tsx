import { q } from '@/lib/db';
import { getProject, projectStatuses } from '@/lib/model';
import { optionalScope, requireScope } from '@/lib/session';
import Link from 'next/link';
import { grantProjectRoleAction, removeStatusAction, revokeProjectRoleAction, updateProjectAction } from '@/app/actions';
import { can } from '@/lib/access';
import { ROLES } from '@/lib/rbac';
import { PageHeader } from '@/components/IssueList';
import { Avatar } from '@/components/ui';
import { Panel, alpha } from '@/components/ui';
import { ProjectEditor } from '@/components/ProjectEditor';
import { PROJECT_TIMEZONES, projectTimezoneOr } from '@/lib/timezone';
import { canOfferRemove } from '@/lib/status-delete';
import { projectTabs } from '../tabs';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const scope = await optionalScope();
  return { title: `${key.toUpperCase()} settings` };
}

export default async function ProjectSettings({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<{ e?: string }> }) {
  const { key } = await params;
  const { e: actionError } = await searchParams;
  const { scope } = await requireScope(`/p/${key}`);
  const project = (await getProject(key, scope))!;
  const canManageMembers = can(scope, 'project.members', project.id);
  const canEditProject = can(scope, 'project.settings', project.id);
  const canManageWorkflow = can(scope, 'project.manage', project.id);
  const [statuses, statusCounts, labels, components, members, everyone] = await Promise.all([
    projectStatuses(project.id),
    q<{ status_id: string; n: number }>(
      `select status_id, count(*)::int as n from squareup.issues where project_id = $1 group by status_id`, [project.id]),
    q<{ id: string; name: string; color: string; n: number }>(
      `select l.id, l.name, l.color, (select count(*) from squareup.issue_labels il where il.label_id = l.id)::int as n
         from squareup.labels l where l.project_id = $1 order by lower(l.name)`, [project.id]),
    q<{ id: string; name: string; description: string | null }>(
      `select id, name, description from squareup.components where project_id = $1 order by lower(name)`, [project.id]),
    q<{ handle: string; display_name: string; kind: string; access: string; avatar_hue: number; role: string; added_by: string | null }>(
      `select a.handle, a.display_name, a.kind, a.access, a.avatar_hue, m.project_role as role, b.handle as added_by
         from squareup.project_members m join squareup.actors a on a.id = m.actor_id
         left join squareup.actors b on b.id = m.added_by
        where m.project_id = $1 order by m.project_role desc, lower(a.handle)`, [project.id]),
    q<{ handle: string; display_name: string; kind: string }>(
      `select handle, display_name, kind from squareup.actors a
        where a.active and not exists (select 1 from squareup.project_members m where m.project_id = $1 and m.actor_id = a.id)
        order by kind, lower(handle)`, [project.id]),
  ]);

  const ticketsIn = new Map(statusCounts.map((r) => [r.status_id, r.n]));

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={project.key}
        title="Project settings"
        subtitle="Workflow, labels and the machine surface for this project."
        tabs={projectTabs(project.key, 'settings')}
      />

      {actionError && (
        <p role="alert" className="mb-4 rounded-xl px-4 py-2.5 text-[13px]"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {actionError}
        </p>
      )}

      {canEditProject && (
        <div className="mb-5">
          <Panel title="Project">
            <ProjectEditor
              projectKey={project.key}
              defaults={{
                name: project.name,
                description: (project.description as string) ?? '',
                hue: project.hue as number,
                archived: Boolean(project.archived),
                timezone: projectTimezoneOr(project.timezone),
              }}
              timezones={PROJECT_TIMEZONES}
              action={updateProjectAction}
            />
          </Panel>
        </div>
      )}

      <div className="mb-5">
        <Panel
          title={`Members (${members.length})`}
          pad={false}
          action={<span className="text-[11px] text-faint">{canManageMembers ? 'you can grant roles here' : 'owners grant roles'}</span>}
        >
          {members.length === 0 && (
            <p className="px-4 py-5 text-[12px] text-faint">
              No explicit members. Full-reach accounts can see this project anyway; a grant sets what they may do here, and it is the only way a scoped account sees it at all.
            </p>
          )}
          {members.map((m) => (
            <div key={m.handle} className="flex flex-wrap items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0">
              <Avatar handle={m.handle} name={m.display_name} kind={m.kind} hue={m.avatar_hue} size={24} />
              <Link href={`/people/${m.handle}`} className="min-w-0 flex-1 truncate text-[13px] hover:accent">
                {m.display_name} <span className="mono text-[11px] text-faint">@{m.handle}</span>
              </Link>
              {m.access === 'scoped' && <span className="chip" style={{ fontSize: '0.5625rem' }}>scoped</span>}
              {canManageMembers ? (
                <>
                  <form action={grantProjectRoleAction} className="flex items-center gap-1.5">
                    <input type="hidden" name="project" value={project.key} />
                    <input type="hidden" name="handle" value={m.handle} />
                    <input type="hidden" name="return_to" value={`/p/${project.key}/settings`} />
                    <select name="role" defaultValue={m.role} className="field !w-auto !py-1 text-[11.5px]">
                      {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                    <button type="submit" className="btn btn-glass btn-sm">Set</button>
                  </form>
                  <form action={revokeProjectRoleAction}>
                    <input type="hidden" name="project" value={project.key} />
                    <input type="hidden" name="handle" value={m.handle} />
                    <input type="hidden" name="return_to" value={`/p/${project.key}/settings`} />
                    <button type="submit" className="btn btn-ghost btn-sm">Remove</button>
                  </form>
                </>
              ) : (
                <span className="chip">{m.role}</span>
              )}
            </div>
          ))}
          {canManageMembers && (
            <form action={grantProjectRoleAction} className="flex flex-wrap items-end gap-2 border-t hairline p-3">
              <input type="hidden" name="project" value={project.key} />
              <input type="hidden" name="return_to" value={`/p/${project.key}/settings`} />
              <div className="min-w-[200px] flex-1">
                <label className="label">Add a member</label>
                <select name="handle" required className="field text-[12.5px]" defaultValue="">
                  <option value="" disabled>Choose…</option>
                  {everyone.map((a) => <option key={a.handle} value={a.handle}>{a.display_name} ({a.kind})</option>)}
                </select>
              </div>
              <div>
                <label className="label">Role</label>
                <select name="role" className="field text-[12.5px]" defaultValue="contributor">
                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </div>
              <button type="submit" className="btn btn-primary btn-sm">Grant</button>
            </form>
          )}
        </Panel>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="Workflow">
          <div className="space-y-2">
            {statuses.map((s) => (
              <div key={s.id} className="flex items-center gap-2.5">
                <span style={{ width: 9, height: 9, borderRadius: 99, background: s.color, boxShadow: `0 0 10px ${s.color}` }} />
                <span className="text-[13px]">{s.name}</span>
                <span className="chip ml-auto" style={{ fontSize: '0.625rem' }}>{s.category.replace('_', ' ')}</span>
                {s.is_default && <span className="chip" style={{ fontSize: '0.625rem' }}>default</span>}
                {canManageWorkflow && canOfferRemove(statuses, s.id, ticketsIn.get(s.id) ?? 0) && (
                  <form action={removeStatusAction}>
                    <input type="hidden" name="project" value={project.key} />
                    <input type="hidden" name="status_id" value={s.id} />
                    <button type="submit" className="btn btn-ghost btn-sm" title="No tickets are in this status">Remove</button>
                  </form>
                )}
              </div>
            ))}
          </div>
          <p className="mt-3 border-t hairline pt-2.5 text-[11px] leading-relaxed text-faint">
            Add a status with <code className="mono">POST /api/v1/projects/{project.key}/statuses</code>; remove an empty one with <code className="mono">DELETE /api/v1/projects/{project.key}/statuses/&lt;id-or-name&gt;</code>. Category drives board grouping and what counts as done.
          </p>
        </Panel>

        <Panel title="Labels">
          {labels.length === 0 ? (
            <p className="text-[12px] text-faint">No labels yet. They are created on the fly when you type one on an issue.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {labels.map((l) => (
                <span key={l.id} className="chip" style={{ background: alpha(l.color, 0.11), borderColor: alpha(l.color, 0.27), color: l.color }}>
                  {l.name} <span className="opacity-60">{l.n}</span>
                </span>
              ))}
            </div>
          )}
        </Panel>

        <Panel title="Components">
          {components.length === 0 ? (
            <p className="text-[12px] text-faint">No components defined.</p>
          ) : (
            <ul className="space-y-1.5 text-[13px]">
              {components.map((c) => <li key={c.id}>{c.name}{c.description ? <span className="text-faint"> · {c.description}</span> : null}</li>)}
            </ul>
          )}
        </Panel>

        <Panel title="Machine surface">
          <dl className="space-y-2 text-[12px]">
            <div><dt className="text-faint">Board</dt><dd className="mono">GET /api/v1/projects/{project.key}/board</dd></div>
            <div><dt className="text-faint">Backlog</dt><dd className="mono">GET /api/v1/issues?project={project.key}&amp;backlog=true</dd></div>
            <div><dt className="text-faint">Grabbable</dt><dd className="mono">GET /api/v1/issues?project={project.key}&amp;claimed=no&amp;unblocked=true</dd></div>
            <div><dt className="text-faint">Webhook</dt><dd className="mono">POST /api/v1/webhooks/github</dd></div>
          </dl>
        </Panel>
      </div>
    </div>
  );
}
