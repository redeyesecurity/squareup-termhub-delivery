import Link from 'next/link';
import { listIssues, listProjects } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { IssueTableV2 } from '@/components/IssueTableV2';
import { SavedViews } from '@/components/SavedViews';
import { Panel } from '@/components/ui';
import { q } from '@/lib/db';
import { ISSUE_TYPES, TYPE_META, type StatusCategory } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'All issues' };

const PAGE_SIZE = 100;

/**
 * The slices are keyed on the status CATEGORY, never the status name.
 * Each project owns its own workflow, so "Waiting QA" exists in one and not the
 * next, and a filter on names would quietly drop a whole project's work from a
 * page whose entire promise is that it holds everything.
 */
const STATE: Record<string, { label: string; categories?: StatusCategory[] }> = {
  open: { label: 'Open', categories: ['todo', 'in_progress'] },
  todo: { label: 'To do', categories: ['todo'] },
  doing: { label: 'In flight', categories: ['in_progress'] },
  done: { label: 'Done', categories: ['done'] },
  all: { label: 'Everything' },
};

const WHO: Record<string, string> = {
  anyone: 'Anyone',
  me: 'Mine',
  unassigned: 'Unassigned',
  held: 'Held',
  free: 'Up for grabs',
};

const SPRINT: Record<string, string> = {
  any: 'Any',
  active: 'Running sprint',
  none: 'No sprint',
};

const ORDER: Record<string, string> = {
  activity: 'Activity',
  updated: 'Touched',
  priority: 'Priority',
  created: 'Newest',
  points: 'Points',
  status: 'Status',
  key: 'Key',
};

/**
 * `activity` is the default, not `updated`. The question people actually ask
 * this page is "what moved", and updated_at answers "what was written to",
 * which a bulk sprint reassignment by the PM satisfies for forty rows at once
 * (SQ-867). The two are labelled apart for the same reason: Activity means
 * somebody did something, Touched means a field changed.
 */
const DEFAULT_ORDER = 'activity';
const DIRS = { asc: 'asc', desc: 'desc' } as const;
const DIR_LABELS: Record<string, string> = { desc: 'Desc', asc: 'Asc' };

// Everything the URL leaves out. A filter sitting on its default is not written
// into the query string, so a link somebody pastes into a ticket says only what
// they actually chose.
const DEFAULTS: Record<string, string> = {
  project: '', state: 'open', who: 'anyone', sprint: 'any', type: '', order: DEFAULT_ORDER, dir: 'desc', q: '',
};

type Params = Record<string, string | undefined>;

/** A value the page knows, or the default. A hand-typed URL cannot widen this. */
function pick(raw: string | undefined, allowed: Record<string, unknown>, fallback: string): string {
  return raw && raw in allowed ? raw : fallback;
}

export default async function IssuesPage({ searchParams }: { searchParams: Promise<Params> }) {
  const { actor, scope } = await requireScope('/issues');
  const sp = await searchParams;

  const state = pick(sp.state, STATE, 'open');
  const who = pick(sp.who, WHO, 'anyone');
  const sprint = pick(sp.sprint, SPRINT, 'any');
  const order = pick(sp.order, ORDER, DEFAULT_ORDER);
  const dir = pick(sp.dir, DIRS, 'desc') as 'asc' | 'desc';
  const type: string = ISSUE_TYPES.find((t) => t === sp.type) ?? '';
  const project = sp.project?.trim() ?? '';
  const term = sp.q?.trim() ?? '';
  const page = Math.max(Number(sp.page) || 0, 0);

  const projects = await listProjects(scope);
  const assignees = await q<{ handle: string; display_name: string; kind: string; avatar_hue: number }>(
    `select handle, display_name, kind, avatar_hue from squareup.actors where active order by kind, lower(handle)`);


  const rows = await listIssues({
    scope,
    project: project || undefined,
    statusCategory: STATE[state].categories,
    type: type ? [type] : undefined,
    sprint: sprint === 'any' ? undefined : sprint,
    assignee: who === 'me' ? actor.handle : who === 'unassigned' ? 'none' : undefined,
    claimed: who === 'held' ? 'yes' : who === 'free' ? 'no' : undefined,
    q: term || undefined,
    order,
    dir,
    limit: PAGE_SIZE + 1,
    offset: page * PAGE_SIZE,
  });
  const issues = rows.slice(0, PAGE_SIZE);
  const more = rows.length > PAGE_SIZE;

  const current: Params = { project, state, who, sprint, type, order, dir, q: term };
  // Any change of filter goes back to page one: page 4 of the old result set
  // is a different set of tickets, and landing on an empty page reads as "no
  // matches" when there are plenty.
  const qs = (patch: Params) => {
    const next = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...current, page: undefined, ...patch })) {
      if (v && v !== DEFAULTS[k]) next.set(k, v);
    }
    const s = next.toString();
    return s ? `/issues?${s}` : '/issues';
  };
  const currentQuery = qs({}).replace(/^\/issues\??/, '');

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Every project"
        title="All issues"
        subtitle="One list across every project you can see. Slice it, then paste the URL."
        actions={
          <Link href={project ? `/new?project=${project}` : '/new'} className="btn btn-primary">
            New issue
          </Link>
        }
      />

      <Panel className="mb-5">
        <form action="/issues" className="mb-3">
          {/* The filters ride along as hidden fields, so searching narrows what
              is on screen rather than resetting the page to its defaults. */}
          {Object.entries(current).map(([k, v]) =>
            k === 'q' || !v || v === DEFAULTS[k] ? null : <input key={k} type="hidden" name={k} value={v} />
          )}
          <div className="flex gap-2">
            <input
              name="q"
              defaultValue={term}
              placeholder="Title, body or key"
              className="field text-[13px]"
            />
            <button type="submit" className="btn btn-glass shrink-0">Filter</button>
            {term && <Link href={qs({ q: undefined })} className="btn btn-ghost shrink-0">Clear</Link>}
          </div>
        </form>

        <div className="space-y-2">
          <FilterRow
            label="Project"
            current={project}
            href={(v) => qs({ project: v || undefined })}
            options={[{ value: '', label: 'All' }, ...projects.map((p) => ({ value: p.key, label: p.key }))]}
          />
          <FilterRow
            label="State"
            current={state}
            href={(v) => qs({ state: v })}
            options={Object.entries(STATE).map(([value, s]) => ({ value, label: s.label }))}
          />
          <FilterRow
            label="Who"
            current={who}
            href={(v) => qs({ who: v })}
            options={Object.entries(WHO).map(([value, label]) => ({ value, label }))}
          />
          <FilterRow
            label="Sprint"
            current={sprint}
            href={(v) => qs({ sprint: v })}
            options={Object.entries(SPRINT).map(([value, label]) => ({ value, label }))}
          />
          <FilterRow
            label="Type"
            current={type}
            href={(v) => qs({ type: v || undefined })}
            options={[{ value: '', label: 'All' }, ...ISSUE_TYPES.map((t) => ({ value: t, label: TYPE_META[t].label }))]}
          />
          <FilterRow
            label="Sort"
            current={order}
            href={(v) => qs({ order: v })}
            options={Object.entries(ORDER).map(([value, label]) => ({ value, label }))}
          />
          <FilterRow
            label="Dir"
            current={dir}
            href={(v) => qs({ dir: v })}
            options={Object.entries(DIR_LABELS).map(([value, label]) => ({ value, label }))}
          />
          <SavedViews currentQuery={currentQuery} />
        </div>
      </Panel>

      <Panel
        pad={false}
        title={`${issues.length}${more ? '+' : ''} issue${issues.length === 1 ? '' : 's'}`}
        action={
          (
            <span className="flex items-center gap-1.5 text-[11px] text-faint">
              {(page > 0 || more) && <span className="tabular-nums">page {page + 1}</span>}
              {page > 0 && <Link href={qs({ page: page > 1 ? String(page - 1) : undefined })} className="btn btn-ghost btn-sm">Previous</Link>}
              {more && <Link href={qs({ page: String(page + 1) })} className="btn btn-ghost btn-sm">Next</Link>}
            </span>
          )
        }
      >
        <IssueTableV2
          issues={issues as unknown as import('@/components/IssueTableV2').TableRow[]}
          assignees={assignees}
          showProject
        />
      </Panel>
    </div>
  );
}

function FilterRow({
  label, options, current, href,
}: {
  label: string;
  options: Array<{ value: string; label: string }>;
  current: string;
  href: (value: string) => string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="eyebrow w-[52px] shrink-0" style={{ fontSize: '0.625rem' }}>{label}</span>
      {options.map((o) => (
        <Link
          key={o.value || 'all'}
          href={href(o.value)}
          className={`btn btn-sm ${current === o.value ? 'btn-primary' : 'btn-glass'}`}
        >
          {o.label}
        </Link>
      ))}
    </div>
  );
}
