import Link from 'next/link';
import { q } from '@/lib/db';
import { claimAgeLabel } from '@/lib/claim-health';
import { getProject, listIssues, listSprints, projectStatuses } from '@/lib/model';
import { claimHealth } from '@/lib/perspective';
import { optionalScope, requireScope } from '@/lib/session';
import { Board, type BoardColumn } from '@/components/Board';
import { PageHeader } from '@/components/IssueList';
import { Empty, Panel } from '@/components/ui';
import { projectTabs } from '../tabs';
import { ISSUE_TYPES, PRIORITIES, PRIORITY_META, TYPE_META, type IssueType, type Priority } from '@/lib/types';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const scope = await optionalScope();
  return { title: `${key.toUpperCase()} board` };
}

export default async function BoardPage({
  params, searchParams,
}: { params: Promise<{ key: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { key } = await params;
  const { scope } = await requireScope(`/p/${key}`);
  const sp = await searchParams;
  const project = (await getProject(key, scope))!;

  const [statuses, sprints, actors] = await Promise.all([
    projectStatuses(project.id),
    listSprints(project.id),
    q<{ handle: string; display_name: string }>(
      `select distinct a.handle, a.display_name from squareup.actors a
         join squareup.issues i on i.assignee_id = a.id where i.project_id = $1 order by a.handle`, [project.id]),
  ]);

  const active = sprints.find((s) => s.state === 'active');
  const sprintParam = sp.sprint ?? (active ? active.id : 'all');

  const issues = await listIssues({ scope, 
    project: project.key,
    sprint: sprintParam === 'all' ? undefined : sprintParam,
    assignee: sp.assignee,
    type: sp.type ? [sp.type] : undefined,
    priority: sp.priority ? [sp.priority] : undefined,
    q: sp.q,
    limit: 500,
  });

  // A card that is held should say how long for, and say out loud when that has
  // stopped meaning anything (SQ-103). One query, for the cards actually held:
  // the verdict is the same one the Perspective panel prints, so the board and
  // the panel cannot disagree about which lanes are abandoned.
  const health = await claimHealth(issues.filter((i) => i.claim_handle).map((i) => i.id));
  const heldFor = (claimAt: string | null) =>
    (claimAt ? claimAgeLabel((Date.now() - new Date(claimAt).getTime()) / 3_600_000) : null);

  const columns: BoardColumn[] = statuses.map((s) => ({
    id: s.id,
    name: s.name,
    category: s.category,
    color: s.color,
    issues: issues
      .filter((i) => i.status_id === s.id)
      .map((i) => ({
        id: i.id, key: i.key, title: i.title, type: i.type as IssueType, priority: i.priority as Priority,
        status_id: i.status_id, story_points: i.story_points,
        epic_key: (i.epic_key as string) ?? null,
        assignee_handle: (i.assignee_handle as string) ?? null,
        assignee_name: (i.assignee_name as string) ?? null,
        assignee_kind: (i.assignee_kind as string) ?? null,
        assignee_hue: (i.assignee_hue as number) ?? 205,
        claim_handle: (i.claim_handle as string) ?? null,
        claim_kind: (i.claim_kind as string) ?? null,
        claim_age: heldFor(i.claim_at),
        claim_flag: health.get(i.id)?.kind ?? null,
        claim_note: health.get(i.id)?.detail ?? null,
        labels: (i.labels as Array<{ id: string; name: string; color: string }>) ?? [],
      })),
  }));

  const qs = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...sp, ...patch })) if (v) next.set(k, v);
    const s = next.toString();
    return `/p/${project.key}/board${s ? `?${s}` : ''}`;
  };

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={project.key}
        title="Board"
        subtitle={
          sprintParam === 'all'
            ? 'Every open item in the project. Drag a card to change its status.'
            : `${sprints.find((s) => s.id === sprintParam)?.name ?? 'Sprint'} · drag a card to change its status.`
        }
        tabs={projectTabs(project.key, 'board')}
        actions={<Link href={`/new?project=${project.key}${sprintParam !== 'all' ? `&sprint_id=${sprintParam}` : ''}`} className="btn btn-primary">New issue</Link>}
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1">
          <Link href={qs({ sprint: 'all' })} className={`btn btn-sm ${sprintParam === 'all' ? 'btn-primary' : 'btn-glass'}`}>All work</Link>
          {sprints.filter((s) => s.state !== 'completed').map((s) => (
            <Link key={s.id} href={qs({ sprint: s.id })} className={`btn btn-sm ${sprintParam === s.id ? 'btn-primary' : 'btn-glass'}`}>
              {s.name}{s.state === 'active' ? ' ·' : ''}
            </Link>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Link href={qs({ assignee: undefined })} className={`btn btn-sm ${!sp.assignee ? 'btn-glass' : 'btn-ghost'}`}>Everyone</Link>
          {actors.slice(0, 6).map((a) => (
            <Link key={a.handle} href={qs({ assignee: sp.assignee === a.handle ? undefined : a.handle })}
              className={`btn btn-sm ${sp.assignee === a.handle ? 'btn-primary' : 'btn-ghost'}`}>
              {a.handle}
            </Link>
          ))}
          {(sp.type || sp.priority || sp.q || sp.assignee) && (
            <Link href={`/p/${project.key}/board`} className="btn btn-ghost btn-sm">Clear</Link>
          )}
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1.5">
          <Link href={qs({ type: undefined })} className={`btn btn-sm ${!sp.type ? 'btn-glass' : 'btn-ghost'}`}>All types</Link>
          {ISSUE_TYPES.map((t) => (
            <Link key={t} href={qs({ type: sp.type === t ? undefined : t })}
              className={`btn btn-sm ${sp.type === t ? 'btn-primary' : 'btn-ghost'}`}>
              {TYPE_META[t].label}
            </Link>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap gap-1.5">
          <Link href={qs({ priority: undefined })} className={`btn btn-sm ${!sp.priority ? 'btn-glass' : 'btn-ghost'}`}>All priorities</Link>
          {PRIORITIES.map((p) => (
            <Link key={p} href={qs({ priority: sp.priority === p ? undefined : p })}
              className={`btn btn-sm ${sp.priority === p ? 'btn-primary' : 'btn-ghost'}`}>
              {PRIORITY_META[p].label}
            </Link>
          ))}
        </div>
      </div>

      {issues.length === 0 ? (
        <Panel><Empty title="Nothing on this board" hint="Change the sprint filter, or create an issue." /></Panel>
      ) : (
        <Board columns={columns} />
      )}
    </div>
  );
}
