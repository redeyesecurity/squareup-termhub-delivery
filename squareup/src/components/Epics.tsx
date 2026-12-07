import Link from 'next/link';
import { q } from '@/lib/db';
import { Empty, Panel, ProgressBar, StatusPill, TypeGlyph } from './ui';
import type { StatusCategory } from '@/lib/types';
import { hasNoChildren } from '@/lib/epic-filter';

export interface EpicRow {
  key: string; title: string; project_key: string; project_hue: number;
  status_name: string; status_category: StatusCategory; status_color: string;
  total: number; done: number; points: string | null; due_date: string | null;
}

export async function epicRows(projectKey?: string): Promise<EpicRow[]> {
  return q<EpicRow>(
    `select e.key, e.title, e.due_date, p.key as project_key, p.hue as project_hue,
            s.name as status_name, s.category as status_category, s.color as status_color,
            (select count(*) from squareup.issues c where c.epic_id = e.id)::int as total,
            (select count(*) from squareup.issues c join squareup.statuses cs on cs.id = c.status_id
              where c.epic_id = e.id and cs.category = 'done')::int as done,
            (select sum(c.story_points) from squareup.issues c where c.epic_id = e.id) as points
       from squareup.issues e
       join squareup.projects p on p.id = e.project_id
       join squareup.statuses s on s.id = e.status_id
      where e.type = 'epic' ${projectKey ? 'and upper(p.key) = upper($1)' : ''}
      order by s.category, p.key, e.number desc`,
    projectKey ? [projectKey] : []);
}

export function EpicGrid({ epics }: { epics: EpicRow[] }) {
  if (!epics.length) {
    return <Panel><Empty title="No epics yet" hint="Create an issue of type epic, then point other issues at it with the Epic field." /></Panel>;
  }
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {epics.map((e) => (
        <Link key={e.key} href={`/t/${e.key}`} className="glass card-lift sheen rounded-2xl p-4">
          <div className="mb-2 flex items-center gap-2">
            <TypeGlyph type="epic" size={17} />
            <span className="mono text-[11px] text-dim">{e.key}</span>
            <span className="mono ml-auto text-[10px] text-faint">{e.project_key}</span>
          </div>
          <p className="mb-3 line-clamp-2 text-[14px] font-medium leading-snug">{e.title}</p>
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <StatusPill name={e.status_name} category={e.status_category} color={e.status_color} />
            {e.points ? <span className="chip">{Number(e.points)} pts</span> : null}
            {e.due_date ? <span className="chip">due {new Date(e.due_date).toLocaleDateString()}</span> : null}
            {hasNoChildren(e) ? <span className="chip" title="Described in prose and never cut, or cut and never linked to this epic" style={{ color: 'rgb(var(--tone-warn-ink))', borderColor: 'rgb(var(--tone-warn) / 0.5)' }}>no children</span> : null}
          </div>
          <div className="mb-1.5 flex items-baseline justify-between text-[11px] text-faint">
            <span>{e.done} of {e.total} issues</span>
            <span>{e.total ? Math.round((e.done / e.total) * 100) : 0}%</span>
          </div>
          <ProgressBar value={e.done} total={e.total} tone="rgb(var(--tone-epic))" />
        </Link>
      ))}
    </div>
  );
}
