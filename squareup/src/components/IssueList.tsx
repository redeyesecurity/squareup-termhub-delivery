import Link from 'next/link';
import type { IssueRow } from '@/lib/model';
import { Avatar, ClaimBadge, Empty, PriorityDot, StatusPill, TypeBadge, alpha, timeAgo } from './ui';
import type { IssueType, Priority, StatusCategory } from '@/lib/types';
import { ISSUE_COLUMNS, nextDir, type IssueColumn } from '@/lib/issue-columns';

/** How the list is currently sorted, and how to build a link that changes it. */
export interface SortState {
  order: string;
  dir: string;
  href: (order: string, dir: string) => string;
}

/**
 * One cell. Returns null when the ticket has nothing for that column, and the
 * caller still renders the spacer, so every row lines up with the header even
 * when a value is missing. A row that collapses its empty cells looks tidy on
 * its own and turns the list into a ragged mess the moment two rows differ.
 */
function cell(col: IssueColumn, issue: IssueRow, showProject: boolean): React.ReactNode {
  const labels = (issue.labels as Array<{ id: string; name: string; color: string }>) ?? [];
  switch (col.id) {
    case 'type':
      return <TypeBadge type={issue.type as IssueType} size={16} />;
    case 'key':
      return <span className="mono text-xs text-dim group-hover:accent">{issue.key}</span>;
    case 'title': {
      const done = issue.status_category === 'done';
      return (
        <span className={`min-w-0 line-clamp-2 text-sm ${done ? 'text-dim line-through decoration-white/25' : ''}`}>
          {issue.title}
        </span>
      );
    }
    case 'labels':
      return (
        <>
          {labels.slice(0, 2).map((l) => (
            <span key={l.id} className="chip" style={{ background: alpha(l.color, 0.11), borderColor: alpha(l.color, 0.27), color: l.color }}>
              {l.name}
            </span>
          ))}
        </>
      );
    case 'claim':
      return issue.claim_handle ? (
        <ClaimBadge
          handle={String(issue.claim_handle)} name={issue.claim_name as string} kind={issue.claim_kind as string}
          expires={issue.claim_expires_at} since={issue.claim_at}
          leaseExpired={issue.claim_lease_expired} holderOffline={issue.claim_holder_offline}
        />
      ) : null;
    case 'project':
      return showProject && issue.project_key
        ? <span className="mono text-[10px] text-faint">{String(issue.project_key)}</span>
        : null;
    case 'points':
      return issue.story_points ? <span className="chip">{Number(issue.story_points)}</span> : null;
    case 'priority':
      return <PriorityDot priority={issue.priority as Priority} />;
    case 'status':
      return (
        <StatusPill
          name={String(issue.status_name)} category={issue.status_category as StatusCategory}
          color={issue.status_color as string}
        />
      );
    case 'assignee':
      return issue.assignee_handle ? (
        <Avatar
          handle={String(issue.assignee_handle)} name={issue.assignee_name as string}
          kind={issue.assignee_kind as string} hue={Number(issue.assignee_hue)}
        />
      ) : (
        <span className="h-[22px] w-[22px] shrink-0 rounded-full border border-dashed" style={{ borderColor: 'rgb(var(--hairline) / 0.35)' }} />
      );
    case 'activity':
      return <span className="text-[10px] text-faint">{timeAgo((issue.last_activity_at ?? issue.updated_at) as string)}</span>;
    case 'updated':
      return <span className="text-[10px] text-faint">{timeAgo(issue.updated_at)}</span>;
    case 'created':
      return <span className="text-[10px] text-faint">{timeAgo(issue.created_at)}</span>;
    default:
      return null;
  }
}

function cls(col: IssueColumn): string {
  const w = col.width ? `${col.width} shrink-0` : 'min-w-0 flex-1';
  const align = col.numeric ? 'justify-end text-right' : '';
  return `flex items-center gap-1 ${w} ${col.hide} ${align}`.trim();
}

/**
 * The clickable header. Rendered as LINKS rather than buttons so sorting works
 * without client JS, the same way every other filter on this page already does,
 * and so a sorted view can be pasted into a ticket and still be that view.
 */
export function IssueListHeader({
  columns, sort, showProject = false,
}: { columns: IssueColumn[]; sort: SortState; showProject?: boolean }) {
  void showProject;
  return (
    <div className="flex items-center gap-3 border-b hairline px-3.5 py-1.5">
      {columns.map((col) => {
        const active = col.order !== null && col.order === sort.order;
        const arrow = active ? (sort.dir === 'asc' ? '\u2191' : '\u2193') : '';
        return (
          <div key={col.id} className={cls(col)}>
            {col.order ? (
              <Link
                href={sort.href(col.order, nextDir(col.order, sort.order, sort.dir))}
                className={`eyebrow transition-colors hover:accent ${active ? 'accent' : 'text-faint'}`}
                style={{ fontSize: '0.625rem' }}
                aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
              >
                {col.label}{arrow}
              </Link>
            ) : (
              <span className="eyebrow text-faint" style={{ fontSize: '0.625rem' }}>{col.label}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function IssueRowItem({
  issue, showProject = false, columns = ISSUE_COLUMNS.filter((c) => c.byDefault || c.locked),
}: { issue: IssueRow; showProject?: boolean; columns?: IssueColumn[] }) {
  return (
    <Link
      href={`/t/${issue.key}`}
      className="group flex items-center gap-3 border-b hairline px-3.5 py-2.5 transition-colors last:border-b-0 row-hover"
    >
      {columns.map((col) => (
        <div key={col.id} className={cls(col)}>{cell(col, issue, showProject)}</div>
      ))}
    </Link>
  );
}

export function IssueList({
  issues, showProject = false, empty = 'Nothing here.', emptyHint, columns, sort,
}: {
  issues: IssueRow[]; showProject?: boolean; empty?: string; emptyHint?: string;
  columns?: IssueColumn[]; sort?: SortState;
}) {
  const cols = columns ?? ISSUE_COLUMNS.filter((c) => c.byDefault || c.locked);
  // The header shows even on an empty result, so a filter that returns nothing
  // still tells you how it was sorted and lets you re-sort without going back.
  return (
    <div>
      {sort ? <IssueListHeader columns={cols} sort={sort} showProject={showProject} /> : null}
      {issues.length === 0
        ? <Empty title={empty} hint={emptyHint} />
        : issues.map((i) => (
            <IssueRowItem key={i.id} issue={i} showProject={showProject} columns={cols} />
          ))}
    </div>
  );
}

export function IssueCard({ issue }: { issue: IssueRow }) {
  const labels = (issue.labels as Array<{ id: string; name: string; color: string }>) ?? [];
  return (
    <Link href={`/t/${issue.key}`} className="glass card-lift block rounded-xl p-3">
      <div className="mb-2 flex items-start gap-2">
        <TypeBadge type={issue.type as IssueType} size={16} />
        <span className="mono text-[10px] text-dim">{issue.key}</span>
        <span className="ml-auto"><PriorityDot priority={issue.priority as Priority} /></span>
      </div>
      <p className="mb-2.5 line-clamp-3 text-[13px] leading-snug">{issue.title}</p>
      {labels.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1">
          {labels.slice(0, 3).map((l) => (
            <span key={l.id} className="chip" style={{ background: alpha(l.color, 0.11), borderColor: alpha(l.color, 0.27), color: l.color, fontSize: '0.625rem' }}>
              {l.name}
            </span>
          ))}
        </div>
      )}
      {issue.claim_handle ? (
        <div className="mb-2">
          <ClaimBadge
            handle={String(issue.claim_handle)} name={issue.claim_name as string} kind={issue.claim_kind as string}
            expires={issue.claim_expires_at} since={issue.claim_at}
            leaseExpired={issue.claim_lease_expired} holderOffline={issue.claim_holder_offline}
          />
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        {issue.epic_key ? (
          <span className="chip" style={{ background: '#A78BFA1c', borderColor: '#A78BFA44', color: 'rgb(var(--tone-epic-ink))', fontSize: '0.625rem' }}>
            ◆ {String(issue.epic_key)}
          </span>
        ) : null}
        {issue.story_points ? <span className="chip" style={{ fontSize: '0.625rem' }}>{Number(issue.story_points)} pt</span> : null}
        <span className="ml-auto">
          {issue.assignee_handle ? (
            <Avatar handle={String(issue.assignee_handle)} name={issue.assignee_name as string} kind={issue.assignee_kind as string} hue={Number(issue.assignee_hue ?? 205)} size={20} />
          ) : (
            <span className="block h-[20px] w-[20px] rounded-full border border-dashed" style={{ borderColor: 'rgb(var(--hairline) / 0.3)' }} />
          )}
        </span>
      </div>
    </Link>
  );
}

export function PageHeader({
  eyebrow, title, subtitle, actions, tabs,
}: {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  tabs?: Array<{ href: string; label: string; active?: boolean }>;
}) {
  return (
    <header className="mb-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          {eyebrow && <p className="eyebrow mb-1.5">{eyebrow}</p>}
          <h1 className="display text-[26px] leading-tight tracking-tight">{title}</h1>
          {subtitle && <div className="mt-1.5 text-[13px] text-dim">{subtitle}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {tabs && (
        <nav className="scroll-x mt-4 flex gap-1 border-b hairline">
          {tabs.map((t) => (
            <Link
              key={t.href}
              href={t.href}
              className="whitespace-nowrap px-3 py-2 text-[13px] font-medium transition-colors"
              style={
                t.active
                  ? { color: 'rgb(var(--ink))', boxShadow: 'inset 0 -2px 0 0 rgb(var(--su-cyan))' }
                  : { color: 'rgb(var(--ink-faint))' }
              }
            >
              {t.label}
            </Link>
          ))}
        </nav>
      )}
    </header>
  );
}
