'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Avatar, PriorityDot, TypeGlyph, alpha } from './ui';
import type { ClaimAlert } from '@/lib/claim-health';
import type { IssueType, Priority } from '@/lib/types';

export interface BoardIssue {
  id: string;
  key: string;
  title: string;
  type: IssueType;
  priority: Priority;
  status_id: string;
  story_points?: number | string | null;
  /** Set on a cross-project board, absent on a project's own. Tints the key so a column can be scanned by project. */
  project_key?: string | null;
  project_hue?: number | null;
  epic_key?: string | null;
  assignee_handle?: string | null;
  assignee_name?: string | null;
  assignee_kind?: string | null;
  assignee_hue?: number | null;
  claim_handle?: string | null;
  claim_kind?: string | null;
  /**
   * How old the claim is, as a compact label rendered on the server. Held as a
   * string rather than a timestamp on purpose: the card is a client component,
   * and an age computed from the browser's clock would differ from the one the
   * server rendered and produce a hydration mismatch.
   */
  claim_age?: string | null;
  /** Set when the claim has stopped meaning anything. See lib/claim-health.ts. */
  claim_flag?: ClaimAlert['kind'] | null;
  /** Why it was flagged, in the words the Perspective panel uses. */
  claim_note?: string | null;
  labels?: Array<{ id: string; name: string; color: string }>;
}

export interface BoardColumn {
  id: string;
  name: string;
  category: string;
  color: string;
  issues: BoardIssue[];
  /**
   * Project keys whose workflow holds this column. Set only on a cross-project
   * board (SQ-352); absent means every card here may land in every column.
   */
  projects?: string[];
}

/**
 * Whether this card may land in this column.
 *
 * A cross-project board merges several configurable workflows, so a column can
 * belong to only some of the projects on it. A move is sent as a status NAME
 * and the API resolves that name inside the issue's OWN project, so a drop into
 * a column that project does not have comes back `status_not_found` once the
 * card has already moved on screen. Asking first is the difference between a
 * refusal and a card that jumps and then jumps back.
 */
export function accepts(col: BoardColumn, issue: BoardIssue): boolean {
  if (!col.projects || !issue.project_key) return true;
  return col.projects.includes(issue.project_key);
}

/**
 * A held card used to render one flat "held" chip whether the claim was taken
 * ten minutes ago or a week ago by an agent that no longer exists (SQ-103). The
 * age is always on it now, and a claim that has stopped meaning anything takes
 * the warning tone rather than leaving a PM to open the ticket to find out.
 *
 * A flagged claim also stops pulsing. The halo means "live", and the whole point
 * of the flag is that this one is not.
 */
const CLAIM_TONE: Record<string, string> = {
  expired_lease: 'bad',
  stale_claim: 'bad',
  at_risk_claim: 'warn',
};

function ClaimChip({ issue }: { issue: BoardIssue }) {
  const tone = (issue.claim_flag && CLAIM_TONE[issue.claim_flag]) || 'claim';
  return (
    <span
      className={`chip ${issue.claim_flag ? '' : 'claim-live'}`}
      title={`held by ${issue.claim_handle}${issue.claim_note ? `: ${issue.claim_note}` : ''}`}
      style={{
        background: `rgb(var(--tone-${tone}) / 0.14)`,
        borderColor: `rgb(var(--tone-${tone}) / 0.45)`,
        color: `rgb(var(--tone-${tone}-ink))`,
        fontSize: '0.5625rem',
      }}
    >
      held{issue.claim_age ? ` ${issue.claim_age}` : ''}
    </span>
  );
}

// v2: a card's left stripe by priority, and a column's header accent by category,
// so a full board reads at a glance without reading a single card.
const PRIORITY_STRIPE: Record<string, string> = {
  critical: 'var(--tone-bad)', high: 'var(--tone-warn)', medium: 'var(--su-cyan)',
  low: 'var(--tone-muted)', trivial: 'var(--tone-muted)',
};
const CATEGORY_TONE: Record<string, string> = {
  todo: 'var(--tone-muted)', in_progress: 'var(--su-cyan)', done: 'var(--tone-good)',
};

export function Board({ columns }: { columns: BoardColumn[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [local, setLocal] = useState<BoardColumn[]>(columns);
  const [error, setError] = useState<string | null>(null);

  // Server data wins whenever it changes underneath us.
  const [seed, setSeed] = useState(columns);
  if (seed !== columns) { setSeed(columns); setLocal(columns); }

  async function move(issueKey: string, toColumn: BoardColumn) {
    const from = local.find((c) => c.issues.some((i) => i.key === issueKey));
    if (!from || from.id === toColumn.id) return;

    const card = from.issues.find((i) => i.key === issueKey)!;
    if (!accepts(toColumn, card)) {
      setError(`${issueKey} is in ${card.project_key}, whose workflow has no "${toColumn.name}" column. Move it on that project's own board, or add the column there.`);
      return;
    }

    // Optimistic: the card lands before the round trip, and snaps back on failure.
    setLocal((cols) =>
      cols.map((c) =>
        c.id === from.id ? { ...c, issues: c.issues.filter((i) => i.key !== issueKey) }
          : c.id === toColumn.id ? { ...c, issues: [{ ...card, status_id: c.id }, ...c.issues] } : c
      )
    );
    setError(null);

    const res = await fetch(`/api/v1/issues/${issueKey}/transition`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: toColumn.name }),
    });
    if (!res.ok) {
      setLocal(columns);
      const j = await res.json().catch(() => null);
      setError(j?.error?.message ?? `Could not move ${issueKey}.`);
      return;
    }
    startTransition(() => router.refresh());
  }

  // What is in the hand, so columns it cannot enter can say so before the drop
  // rather than after the round trip.
  const carried = dragKey ? local.flatMap((c) => c.issues).find((i) => i.key === dragKey) ?? null : null;
  // Every project on the board, so a column can say who has it only when that
  // is not everyone. Naming all three projects under all nine columns is noise.
  const onBoard = new Set(local.flatMap((c) => c.projects ?? []));

  return (
    <>
      {error && (
        <p className="mb-3 rounded-lg px-3 py-2 text-xs"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {error}
        </p>
      )}
      <div className={`scroll-x flex items-start gap-3 pb-4 ${pending ? 'opacity-80' : ''}`}>
        {local.map((col) => {
          const closed = carried !== null && !accepts(col, carried);
          return (
          <div
            key={col.id}
            // No preventDefault on a column this card cannot enter: the browser
            // then shows the no-drop cursor, so the refusal is visible in the
            // hand rather than as a message after the fact.
            onDragOver={(e) => { if (closed) return; e.preventDefault(); setOver(col.id); }}
            onDragLeave={() => setOver((v) => (v === col.id ? null : v))}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              const k = e.dataTransfer.getData('text/plain') || dragKey;
              if (k) void move(k, col);
              setDragKey(null);
            }}
            className={`glass flex w-[286px] shrink-0 flex-col rounded-2xl transition-colors ${closed ? 'opacity-40' : ''}`}
            style={over === col.id ? { borderColor: 'rgb(var(--tone-claim) / 0.6)', background: 'rgb(var(--tone-claim) / 0.08)' } : undefined}
          >
            <header className="flex items-center gap-2 border-b hairline px-3.5 py-2.5"
              style={{ boxShadow: `inset 0 3px 0 0 rgb(${CATEGORY_TONE[col.category] ?? 'var(--tone-muted)'} / 0.7)` }}>
              <span style={{ width: 7, height: 7, borderRadius: 99, background: col.color, boxShadow: `0 0 8px ${col.color}` }} />
              <h3 className="eyebrow" style={{ fontSize: '0.6875rem', color: 'rgb(var(--ink-dim))' }}>{col.name}</h3>
              <span className="ml-auto flex items-center gap-1.5">
                {(() => { const pts = col.issues.reduce((t, i) => t + (Number(i.story_points) || 0), 0); return pts > 0 ? <span className="badge badge-neutral" style={{ fontSize: '0.5625rem' }}>{pts} pts</span> : null; })()}
                <span className="mono text-[11px] text-faint">{col.issues.length}</span>
              </span>
            </header>
            {col.projects && col.projects.length < onBoard.size && (
              <p className="px-3.5 pt-1.5 text-[10px] text-faint">
                only in {col.projects.join(', ')}
              </p>
            )}

            <div className="flex-1 space-y-2 p-2.5" style={{ minHeight: 120 }}>
              {col.issues.length === 0 && (
                <p className="px-2 py-6 text-center text-[11px] text-faint">Drop a card here</p>
              )}
              {col.issues.map((issue) => (
                <article
                  key={issue.key}
                  draggable
                  onDragStart={(e) => { e.dataTransfer.setData('text/plain', issue.key); setDragKey(issue.key); }}
                  onDragEnd={() => { setDragKey(null); setOver(null); }}
                  className={`glass card-lift cursor-grab rounded-xl p-2.5 active:cursor-grabbing ${dragKey === issue.key ? 'opacity-40' : ''}`}
                  style={{ boxShadow: `inset 3px 0 0 0 rgb(${PRIORITY_STRIPE[issue.priority] ?? 'var(--tone-muted)'} / 0.85)` }}
                >
                  <div className="mb-1.5 flex items-center gap-1.5">
                    <TypeGlyph type={issue.type} size={15} />
                    <Link
                      href={`/t/${issue.key}`}
                      className="mono text-[10px] text-dim hover:underline"
                      style={issue.project_key ? { color: `hsl(${Number(issue.project_hue ?? 205)} 80% 70%)` } : undefined}
                    >
                      {issue.key}
                    </Link>
                    <span className="ml-auto"><PriorityDot priority={issue.priority} /></span>
                  </div>
                  <Link href={`/t/${issue.key}`} className="mb-2 block text-[12.5px] leading-snug hover:underline">
                    {issue.title}
                  </Link>
                  {issue.labels && issue.labels.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap gap-1">
                      {issue.labels.slice(0, 2).map((l) => (
                        <span key={l.id} className="chip" style={{ background: alpha(l.color, 0.11), borderColor: alpha(l.color, 0.27), color: l.color, fontSize: '0.5625rem' }}>
                          {l.name}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="flex items-center gap-1.5">
                    {issue.epic_key && (
                      <Link href={`/t/${issue.epic_key}`} className="chip"
                        style={{ background: '#A78BFA1c', borderColor: '#A78BFA44', color: 'rgb(var(--tone-epic-ink))', fontSize: '0.5625rem' }}>
                        ◆ {issue.epic_key}
                      </Link>
                    )}
                    {issue.story_points ? <span className="chip" style={{ fontSize: '0.5625rem' }}>{Number(issue.story_points)}</span> : null}
                    {issue.claim_handle && <ClaimChip issue={issue} />}
                    <span className="ml-auto">
                      {issue.assignee_handle ? (
                        <Avatar handle={issue.assignee_handle} name={issue.assignee_name} kind={issue.assignee_kind} hue={Number(issue.assignee_hue ?? 205)} size={19} />
                      ) : (
                        <span className="block h-[19px] w-[19px] rounded-full border border-dashed" style={{ borderColor: 'rgb(var(--hairline) / 0.3)' }} />
                      )}
                    </span>
                  </div>
                </article>
              ))}
            </div>
          </div>
          );
        })}
      </div>
    </>
  );
}
