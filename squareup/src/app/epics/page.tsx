import Link from 'next/link';
import { listProjects } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { EpicGrid, epicRows } from '@/components/Epics';
import { Toolbar } from '@/components/ui';
import { applyEpicFilter, epicQuery, parseEpicFilter, type EpicFilter } from '@/lib/epic-filter';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Epics' };

const STATUS_LABELS: Array<{ value: EpicFilter['status']; label: string }> = [
  { value: 'all', label: 'Everything' },
  { value: 'open', label: 'Hide completed' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'done', label: 'Completed' },
];
const SORT_LABELS: Array<{ value: EpicFilter['sort']; label: string }> = [
  { value: 'default', label: 'Newest' },
  { value: 'progress', label: 'Least done' },
  { value: 'points', label: 'Most points' },
  { value: 'due', label: 'Due soonest' },
];

// URL-driven so a view is linkable and survives a reload, like /perspective
// (SQ-1337, #304). The rows are what epicRows() always returned; the filter
// and the sort are pure (src/lib/epic-filter.ts) and pinned by a check script.
export default async function EpicsPage({ searchParams }: { searchParams: Promise<{ status?: string; project?: string; sort?: string }> }) {
  const { scope } = await requireScope('/epics');
  const filter = parseEpicFilter(await searchParams);
  const [all, projects] = await Promise.all([epicRows(), listProjects(scope)]);
  const epics = applyEpicFilter(all, filter);
  const chip = (active: boolean) => `btn btn-sm ${active ? 'btn-primary' : 'btn-glass'}`;
  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Across every project"
        title="Epics"
        subtitle="Bodies of work, with the roll-up of everything hanging under them."
        actions={projects.length ? <Link href={`/new?project=${projects[0].key}&type=epic`} className="btn btn-primary">New epic</Link> : null}
      />
      <div className="glass sheen mb-4 rounded-2xl px-4 py-3">
        <Toolbar>
          <span className="eyebrow mr-1">Show</span>
          {STATUS_LABELS.map((s) => (
            <Link key={s.value} href={epicQuery(filter, { status: s.value })} className={chip(filter.status === s.value)}>{s.label}</Link>
          ))}
          <span className="eyebrow ml-3 mr-1">Sort</span>
          {SORT_LABELS.map((s) => (
            <Link key={s.value} href={epicQuery(filter, { sort: s.value })} className={chip(filter.sort === s.value)}>{s.label}</Link>
          ))}
        </Toolbar>
        {projects.length > 1 && (
          <Toolbar className="mt-2">
            <span className="eyebrow mr-1">Project</span>
            <Link href={epicQuery(filter, { project: null })} className={chip(!filter.project)}>All</Link>
            {projects.map((p) => (
              <Link key={p.key} href={epicQuery(filter, { project: p.key })} className={chip(filter.project === p.key.toUpperCase())}>{p.key}</Link>
            ))}
            <span className="ml-auto text-[11px] text-faint">{epics.length} of {all.length}</span>
          </Toolbar>
        )}
      </div>
      <EpicGrid epics={epics} />
    </div>
  );
}
