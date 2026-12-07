import Link from 'next/link';
import { listIssues } from '@/lib/model';
import { mergeColumns, sprintBoardStatuses, sprintOverview } from '@/lib/perspective';
import { requireScope } from '@/lib/session';
import { Board, type BoardColumn, type BoardIssue } from '@/components/Board';
import { PageHeader } from '@/components/IssueList';
import { Empty, Panel } from '@/components/ui';
import type { IssueType, Priority } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sprint board' };

/**
 * The whole fleet's day as one kanban board (SQ-352).
 *
 * The cross-project sprint OVERVIEW shipped first (#100, #102) and answers how
 * far through the sprints are. It does not answer where the work actually sits,
 * and that question was still one project's board at a time: five tabs, and the
 * queue building up in one project's In Review invisible from the others.
 *
 * Columns are merged from every contributing project's workflow rather than
 * assumed, because the workflow is configurable per project. A card is moved by
 * status NAME, which the API resolves inside that card's own project, so a
 * cross-project drag needs no new endpoint and no cross-project status table.
 */
export default async function SprintBoardPage({
  searchParams,
}: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { scope } = await requireScope('/board');
  const sp = await searchParams;

  const LIMIT = 500;
  const [statuses, sprints, issues] = await Promise.all([
    sprintBoardStatuses(scope),
    sprintOverview(scope),
    listIssues({
      scope,
      sprint: 'active',
      assignee: sp.assignee,
      type: sp.type ? [sp.type] : undefined,
      priority: sp.priority ? [sp.priority] : undefined,
      q: sp.q,
      limit: LIMIT,
    }),
  ]);

  const running = sprints.filter((s) => s.state === 'active');
  const merged = mergeColumns(statuses);

  // Cards land in a column by the NAME of their status, the same identity the
  // merge used. Their own status id is per project and cannot be matched here.
  const columns: BoardColumn[] = merged.map((col) => ({
    id: col.id,
    name: col.name,
    category: col.category,
    color: col.color,
    projects: col.projects,
    issues: issues
      .filter((i) => String(i.status_name ?? '').trim().toLowerCase() === col.id)
      .map((i): BoardIssue => ({
        id: i.id, key: i.key, title: i.title, type: i.type as IssueType, priority: i.priority as Priority,
        status_id: i.status_id, story_points: i.story_points,
        project_key: (i.project_key as string) ?? null,
        project_hue: (i.project_hue as number) ?? 205,
        epic_key: (i.epic_key as string) ?? null,
        assignee_handle: (i.assignee_handle as string) ?? null,
        assignee_name: (i.assignee_name as string) ?? null,
        assignee_kind: (i.assignee_kind as string) ?? null,
        assignee_hue: (i.assignee_hue as number) ?? 205,
        claim_handle: (i.claim_handle as string) ?? null,
        claim_kind: (i.claim_kind as string) ?? null,
        labels: (i.labels as Array<{ id: string; name: string; color: string }>) ?? [],
      })),
  }));

  // Who is on the board, taken from the cards rather than a second query: the
  // filter should offer the people with work in today's sprints, not everyone
  // who has ever been assigned anything.
  const actors = [...new Set(issues.map((i) => i.assignee_handle as string | null).filter(Boolean) as string[])].sort();

  const qs = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...sp, ...patch })) if (v) next.set(k, v);
    const s = next.toString();
    return `/board${s ? `?${s}` : ''}`;
  };

  const filtered = Boolean(sp.assignee || sp.type || sp.priority || sp.q);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Across every project"
        title="Sprint board"
        subtitle={
          running.length
            ? `Everything in today's ${running.length === 1 ? 'sprint' : `${running.length} sprints`}, in one set of columns. Drag a card to change its status.`
            : 'Everything in the running sprints. Nothing is running right now.'
        }
        actions={<Link href="/perspective" className="btn btn-glass">Perspective</Link>}
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1">
          {running.map((s) => (
            <Link
              key={s.sprint_id}
              href={`/p/${s.project_key}/sprints/${s.sprint_id}`}
              className="btn btn-glass btn-sm"
              title={s.goal ?? undefined}
            >
              {s.project_key} {s.name}
              <span className="ml-1.5 tabular-nums text-faint">{s.done}/{s.total}</span>
            </Link>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Link href={qs({ assignee: undefined })} className={`btn btn-sm ${!sp.assignee ? 'btn-glass' : 'btn-ghost'}`}>Everyone</Link>
          {actors.slice(0, 8).map((handle) => (
            <Link key={handle} href={qs({ assignee: sp.assignee === handle ? undefined : handle })}
              className={`btn btn-sm ${sp.assignee === handle ? 'btn-primary' : 'btn-ghost'}`}>
              {handle}
            </Link>
          ))}
          {filtered && <Link href="/board" className="btn btn-ghost btn-sm">Clear</Link>}
        </div>
      </div>

      {issues.length === 0 ? (
        <Panel>
          {running.length === 0 ? (
            <Empty
              title="No sprint is running"
              hint="Start one on a project's Sprints tab and its work appears here."
            />
          ) : (
            <Empty
              title="Nothing on the board"
              hint={filtered ? 'Clear the filter, or put issues in the running sprints.' : 'The running sprints hold no issues yet.'}
            />
          )}
        </Panel>
      ) : (
        <>
          <Board columns={columns} />
          {/* A board that quietly stops at the cap is a board that lies about
              the day, so say so rather than rendering a shorter column. */}
          {issues.length >= LIMIT && (
            <p className="mt-1 text-[11px] text-faint">
              Showing the first {LIMIT} issues. Filter by assignee, or use a project&rsquo;s own board, to see the rest.
            </p>
          )}
        </>
      )}
    </div>
  );
}
