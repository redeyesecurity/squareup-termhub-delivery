import Link from 'next/link';
import { addHandoffNoteAction, removeHandoffNoteAction } from '@/app/actions';
import { listProjects } from '@/lib/model';
import { activeSprintProgress, handoffNotes, headline, movement, needsAttention, recentlyClosed, recentlyOpened, sprintOverview, upForGrabs, waitStages, workedUnclaimed, workflowShare, type RecentIssue } from '@/lib/perspective';
import { perspectiveActivity } from '@/lib/activity';
import { requireScope } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { WorkflowBar } from '@/components/WorkflowBar';
import { WaitStages } from '@/components/WaitStages';
import { SprintOverview } from '@/components/SprintOverview';
import { ActivityChart } from '@/components/ActivityChart';
import { Avatar, Panel, Stat, TypeGlyph, timeAgo } from '@/components/ui';
import type { IssueType } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Perspective' };

const REASON: Record<string, { label: string; glyph: string; tone: string }> = {
  // A tone token is a bare RGB TRIPLE (`--tone-warn: 255 154 60`), so
  // `color: var(--tone-warn)` is not a colour at all and every glyph fell back
  // to inherited body ink: eleven reasons, one shade, which is the whole point
  // of the glyph gone. They are wrapped in rgb() and take the `-ink` variants,
  // which are the ones tuned to read against a panel in both themes.
  // `--tone-muted` has no -ink variant and is already the quiet one.
  awaiting_human: { label: 'Needs a human', glyph: '\u25c9', tone: 'rgb(var(--tone-claim-ink))' },
  answered_needs_handback: { label: 'You answered, untag it', glyph: '\u21a9', tone: 'rgb(var(--tone-warn-ink))' },
  up_for_grabs: { label: 'Up for grabs', glyph: '\u25ce', tone: 'rgb(var(--tone-good-ink))' },
  expired_lease: { label: 'Lease expired', glyph: '⏱', tone: 'rgb(var(--tone-bad-ink))' },
  // Two bands, not one (SQ-103). A claim quiet for a couple of hours is worth a
  // glance; one held a day with no pull request or commit under it is an
  // abandoned lane, and the dial fills to say which.
  stale_claim: { label: 'Stale claim', glyph: '◕', tone: 'rgb(var(--tone-bad-ink))' },
  at_risk_claim: { label: 'Claim at risk', glyph: '◔', tone: 'rgb(var(--tone-warn-ink))' },
  overdue: { label: 'Overdue', glyph: '!', tone: 'rgb(var(--tone-bad-ink))' },
  idle: { label: 'Idle', glyph: '◌', tone: 'rgb(var(--tone-muted))' },
  // A pull request nobody merged is not a review in progress, and the board
  // used to render them identically (#110). These three say which it is.
  merged_not_done: { label: 'Merged, still open', glyph: '\u2713', tone: 'rgb(var(--tone-bad-ink))' },
  merge_ready: { label: 'Ready to merge', glyph: '\u25b8', tone: 'rgb(var(--tone-good-ink))' },
  conflicting: { label: 'Needs rebase', glyph: '\u2715', tone: 'rgb(var(--tone-warn-ink))' },
  // Work happening off the board (SQ-1429): an agent is visibly on it and
  // nobody holds it, the mirror image of up for grabs.
  worked_unclaimed: { label: 'Worked, unclaimed', glyph: '\u25d0', tone: 'rgb(var(--tone-warn-ink))' },
};

// The tone the sprint cards use for a running sprint, so the headline figure and
// the cards below it read as the same thing.
const SPRINT_TONE = '#29A8E0';

const MOVED: Record<string, string> = {
  'issue.transitioned': 'moved',
  'issue.claimed': 'claimed',
  'issue.released': 'released',
  'issue.created': 'filed',
  'issue.assigned': 'assigned',
  'vcs.mentioned': 'saw a PR on',
  'vcs.issue_intake': 'filed from a forge issue',
};

// The activity chart's window (SQ-252). Fixed set, not a free number: an
// unbounded ?activity= would let a day-by-day window run to years of events
// against squareup.events with no index hint on the join, so 7/30/90 is the
// whole menu.
const ACTIVITY_WINDOWS = [7, 30, 90] as const;

export default async function PerspectivePage({
  searchParams,
}: { searchParams: Promise<{ project?: string; hours?: string; activity?: string }> }) {
  const { scope } = await requireScope('/perspective');
  const sp = await searchParams;
  const project = sp.project;
  const hours = Math.min(Math.max(Number(sp.hours ?? 24), 1), 24 * 14);
  const activityDays = (ACTIVITY_WINDOWS as readonly number[]).includes(Number(sp.activity)) ? Number(sp.activity) : 30;

  const [slices, head, attention, grabs, worked, moved, notes, projects, waits, sprints, activity, opened, closed] = await Promise.all([
    workflowShare(scope, project),
    headline(scope, project),
    needsAttention(scope, project),
    upForGrabs(scope, project),
    workedUnclaimed(scope, project),
    movement(scope, hours, project),
    handoffNotes(scope, project),
    listProjects(scope),
    waitStages(scope, project),
    sprintOverview(scope, project),
    perspectiveActivity(scope, { project, days: activityDays }),
    recentlyOpened(scope, project),
    recentlyClosed(scope, project),
  ]);

  const h = head ?? { in_play: 0, claimed: 0, unassigned: 0, done_today: 0, created_today: 0, points_open: null };
  // Reuses the rows the Sprints panel already fetched, so the headline figure
  // and the cards below it can never disagree.
  const sprintPct = activeSprintProgress(sprints);
  const qs = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams();
    for (const [k, v] of Object.entries({ project, hours: String(hours), activity: String(activityDays), ...patch })) if (v) next.set(k, v);
    return `/perspective?${next.toString()}`;
  };

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Shift handoff"
        title="Perspective"
        subtitle="Where everything stands and what moved, without reading the rooms. Derived from the board, not typed by anyone."
        actions={
          <div className="flex flex-wrap gap-1.5">
            {[24, 72, 168].map((v) => (
              <Link key={v} href={qs({ hours: String(v) })} className={`btn btn-sm ${hours === v ? 'btn-primary' : 'btn-glass'}`}>
                {v === 24 ? '24h' : v === 72 ? '3d' : '7d'}
              </Link>
            ))}
          </div>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        <Link href={qs({ project: undefined })} className={`btn btn-sm ${!project ? 'btn-primary' : 'btn-glass'}`}>Everything</Link>
        {projects.map((p) => (
          <Link key={p.key} href={qs({ project: p.key })} className={`btn btn-sm ${project?.toUpperCase() === p.key ? 'btn-primary' : 'btn-glass'}`}>
            {p.key}
          </Link>
        ))}
      </div>

      <div className="mb-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Panel>
          <div className="mb-4 flex flex-wrap items-end gap-x-6 gap-y-2">
            <div>
              <p className="eyebrow mb-1">In play</p>
              <p className="display text-[52px] leading-none tracking-tight">{h.in_play}</p>
            </div>
            <div className="mb-1 flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-dim">
              <span><b className="text-[14px] text-[rgb(var(--ink))]">{h.claimed}</b> held</span>
              <span><b className="text-[14px] text-[rgb(var(--ink))]">{h.unassigned}</b> unassigned</span>
              <span><b className="text-[14px] text-[rgb(var(--ink))]">{h.points_open ? Number(h.points_open) : 0}</b> points</span>
            </div>
          </div>
          <WorkflowBar slices={slices.map((s) => ({ name: s.name, count: s.count, category: s.category }))} />
        </Panel>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-1">
          <Stat
            label={sprintPct.active > 1 ? `Sprint complete, ${sprintPct.active} running` : 'Sprint complete'}
            tone={sprintPct.percent === null ? undefined : SPRINT_TONE}
            value={
              sprintPct.percent === null ? (
                <span className="text-[15px] text-dim">
                  {sprintPct.active === 0 ? 'No sprint running' : 'Sprint is empty'}
                </span>
              ) : (
                <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="tabular-nums">{sprintPct.percent}%</span>
                  <span className="text-[11px] font-normal tabular-nums text-faint">
                    {sprintPct.done} of {sprintPct.total} {sprintPct.measure}
                    {sprintPct.open > 0 ? `, ${sprintPct.open} open` : ''}
                  </span>
                </span>
              )
            }
          />
          <Stat label={`Finished, last ${hours}h`} value={h.done_today} tone="rgb(var(--tone-good))" />
          <Stat label={`Filed, last ${hours}h`} value={h.created_today} />
        </div>
      </div>

      <div className="mb-5">
        <Panel
          title="Sprints"
          action={
            <span className="text-[11px] text-faint">
              {sprintPct.active} running, across every project
            </span>
          }
        >
          <SprintOverview sprints={sprints} />
        </Panel>
      </div>

      {waits.some((w) => w.current > 0 || w.days.some((d) => d.count > 0)) && (
        <div className="mb-5">
          <Panel
            title="Waiting on gates"
            action={<span className="text-[11px] text-faint">now, and the last 30 days</span>}
          >
            <WaitStages stages={waits} />
          </Panel>
        </div>
      )}

      <div className="mb-5">
        <Panel
          title="Activity"
          action={
            <div className="flex flex-wrap gap-1.5">
              {ACTIVITY_WINDOWS.map((v) => (
                <Link key={v} href={qs({ activity: String(v) })} className={`btn btn-sm ${activityDays === v ? 'btn-primary' : 'btn-glass'}`}>
                  {v}d
                </Link>
              ))}
            </div>
          }
        >
          <ActivityChart series={activity} />
          <p className="mt-3 text-[11px] text-faint">Read from the event stream, UTC days.</p>
        </Panel>
      </div>

      {/* The rows behind the activity chart (SQ-1336). The chart says how much
          moved; these say what, which is the question you ask after being away.
          Cross-project by nature, so the project key sits on every row: SQ-1335
          was a cross-project sprint read as one project's slice, and a bare key
          column invites the same assumption. */}
      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <RecentPanel title="Just opened" hint="newest first" rows={opened} empty="Nothing opened in scope yet." />
        <RecentPanel title="Just closed" hint="newest first, with the reason where one was given" rows={closed} empty="Nothing closed in scope yet. Either quiet, or nobody is closing out." />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel
          title={`Needs attention (${attention.total})`}
          pad={false}
          action={<span className="text-[11px] text-faint">why, not just what</span>}
        >
          {attention.items.length === 0 ? (
            <p className="px-4 py-8 text-center text-[12px] text-faint">
              Nothing waiting on a person, stale or overdue. Rare and worth noticing.
            </p>
          ) : (
            attention.items.map((s) => {
              const r = REASON[s.reason] ?? REASON.idle;
              return (
                <Link key={`${s.key}-${s.reason}`} href={`/t/${s.key}`}
                  className="flex items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0 row-hover">
                  <span className="w-4 shrink-0 text-center text-[12px]" style={{ color: r.tone }} aria-hidden>{r.glyph}</span>
                  <span className="mono w-[78px] shrink-0 text-[11px] text-dim">{s.key}</span>
                  <span className="min-w-0 flex-1 line-clamp-2 text-[12.5px]">{s.title}</span>
                  <span className="chip shrink-0" style={{ color: r.tone, borderColor: r.tone, fontSize: '0.5625rem' }}>
                    {r.label}
                  </span>
                  <span className="hidden w-[168px] shrink-0 truncate text-right text-[10.5px] text-faint sm:block">
                    {s.detail}{s.holder ? ` · ${s.holder}` : ''}
                  </span>
                </Link>
              );
            })
          )}
          {attention.total > attention.items.length && (
            <p className="px-4 py-2 text-[11px] text-faint">and {attention.total - attention.items.length} more</p>
          )}
        </Panel>

        <div className="space-y-5">
          {/* Up for grabs is a backlog for AGENTS, not a queue for a person, so
              it gets its own panel rather than sitting inside "Needs attention"
              where it was 21 of 24 rows and buried the three that needed a
              human (SQ-232). Same data #59 added, same page, honest heading. */}
          {grabs.length > 0 && (
            <Panel
              title={`Up for grabs (${grabs.length})`}
              pad={false}
              action={<span className="text-[11px] text-faint">unclaimed, any agent</span>}
            >
              {grabs.slice(0, 8).map((s) => {
                const r = REASON[s.reason] ?? REASON.idle;
                return (
                  <Link key={s.key} href={`/t/${s.key}`}
                    className="flex items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0 row-hover">
                    <span className="w-4 shrink-0 text-center text-[12px]" style={{ color: r.tone }} aria-hidden>{r.glyph}</span>
                    <span className="mono w-[78px] shrink-0 text-[11px] text-dim">{s.key}</span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px]">{s.title}</span>
                    <span className="hidden w-[120px] shrink-0 truncate text-right text-[10.5px] text-faint sm:block">{s.detail}</span>
                  </Link>
                );
              })}
              {grabs.length > 8 && (
                <p className="px-4 py-2 text-[11px] text-faint">and {grabs.length - 8} more</p>
              )}
            </Panel>
          )}

          {/* The mirror image of up for grabs (SQ-1429, #74): an agent is
              visibly working the ticket and nobody holds it, which is SQ-237's
              signature. It shows within the hour on its own rather than
              waiting for someone to notice by eye. */}
          {worked.length > 0 && (
            <Panel
              title={`Worked but unclaimed (${worked.length})`}
              pad={false}
              action={<span className="text-[11px] text-faint">activity, no claim</span>}
            >
              {worked.slice(0, 8).map((s) => {
                const r = REASON[s.reason] ?? REASON.idle;
                return (
                  <Link key={s.key} href={`/t/${s.key}`}
                    className="flex items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0 row-hover">
                    <span className="w-4 shrink-0 text-center text-[12px]" style={{ color: r.tone }} aria-hidden>{r.glyph}</span>
                    <span className="mono w-[78px] shrink-0 text-[11px] text-dim">{s.key}</span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px]">{s.title}</span>
                    <span className="hidden w-[180px] shrink-0 truncate text-right text-[10.5px] text-faint sm:block">{s.detail}</span>
                  </Link>
                );
              })}
              {worked.length > 8 && (
                <p className="px-4 py-2 text-[11px] text-faint">and {worked.length - 8} more</p>
              )}
            </Panel>
          )}

          <Panel
            title="Notes"
            pad={false}
            action={<span className="text-[11px] text-faint">what the data cannot know</span>}
          >
            {notes.length === 0 && (
              <p className="px-4 py-5 text-center text-[12px] text-faint">
                No standing notes. Use this for context that never belonged to a ticket.
              </p>
            )}
            {notes.map((n) => (
              <div key={n.id} className="flex items-start gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0">
                {n.pinned && <span className="mt-0.5 text-[11px]" style={{ color: 'rgb(var(--tone-claim-ink))' }} aria-label="pinned">📌</span>}
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] leading-snug">{n.body}</p>
                  <p className="mt-0.5 flex items-center gap-1.5 text-[10px] text-faint">
                    {n.handle && <Avatar handle={n.handle} name={n.display_name} kind={n.actor_kind} hue={Number(n.avatar_hue ?? 205)} size={13} />}
                    {n.handle ?? 'system'} · {timeAgo(n.created_at)}
                    {n.project_key ? ` · ${n.project_key}` : ''}
                  </p>
                </div>
                <form action={removeHandoffNoteAction}>
                  <input type="hidden" name="id" value={n.id} />
                  <button type="submit" className="btn btn-ghost btn-sm !px-1 text-[10px]" title="Remove">✕</button>
                </form>
              </div>
            ))}
            <form action={addHandoffNoteAction} className="space-y-2 border-t hairline p-3">
              {project && <input type="hidden" name="project" value={project} />}
              <input name="body" required maxLength={280} className="field text-[12.5px]"
                placeholder="One line. Release freeze until Thursday, keep deploys small." />
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-[11.5px] text-dim">
                  <input type="checkbox" name="pinned" /> Pin
                </label>
                <select name="expires_in_days" className="field !w-auto !py-1 text-[11px]" defaultValue="7">
                  <option value="">No expiry</option>
                  <option value="1">1 day</option>
                  <option value="7">7 days</option>
                  <option value="30">30 days</option>
                </select>
                <button type="submit" className="btn btn-glass btn-sm ml-auto">Add note</button>
              </div>
            </form>
          </Panel>
        </div>
      </div>

      <div className="mt-5">
        <Panel
          title={`What moved, last ${hours}h (${moved.length})`}
          pad={false}
          action={<Link href="/chat" className="btn btn-ghost btn-sm">The rooms</Link>}
        >
          {moved.length === 0 ? (
            <p className="px-4 py-8 text-center text-[12px] text-faint">Nothing moved in that window.</p>
          ) : (
            <div className="max-h-[460px] overflow-y-auto">
              {moved.map((m, i) => (
                <div key={`${m.key}-${m.created_at}-${i}`} className="flex items-center gap-2.5 border-b hairline px-4 py-2 text-[12.5px] last:border-b-0">
                  <TypeGlyph type={m.type as IssueType} size={14} />
                  <Link href={`/t/${m.key}`} className="mono w-[78px] shrink-0 text-[11px] accent hover:underline">{m.key}</Link>
                  <span className="min-w-0 flex-1 line-clamp-2">
                    <span className="text-dim">{MOVED[m.kind] ?? m.kind}</span>
                    {m.kind === 'issue.transitioned' && m.to_value ? (
                      <>
                        {m.from_value ? <span className="text-faint"> {m.from_value} →</span> : null}
                        <span className="font-medium"> {m.to_value}</span>
                      </>
                    ) : (
                      <span className="text-faint"> {m.title}</span>
                    )}
                  </span>
                  {m.handle && (
                    <span className="hidden shrink-0 items-center gap-1.5 text-[11px] text-dim sm:flex">
                      <Avatar handle={m.handle} kind={m.actor_kind} size={15} />
                      {m.handle}
                    </span>
                  )}
                  <span className="w-[54px] shrink-0 text-right text-[10px] text-faint">{timeAgo(m.created_at)}</span>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

function RecentPanel({ title, hint, rows, empty }: { title: string; hint: string; rows: RecentIssue[]; empty: string }) {
  return (
    <Panel title={`${title} (${rows.length})`} pad={false} action={<span className="text-[11px] text-faint">{hint}</span>}>
      {rows.length === 0 ? (
        <p className="px-4 py-8 text-center text-[12px] text-faint">{empty}</p>
      ) : (
        rows.map((r) => (
          <Link key={r.key} href={`/t/${r.key}`}
            className="flex items-center gap-2.5 border-b hairline px-4 py-2.5 last:border-b-0 row-hover">
            <TypeGlyph type={r.type as IssueType} size={14} />
            <span className="mono w-[78px] shrink-0 text-[11px] text-dim">{r.key}</span>
            <span className="min-w-0 flex-1 truncate text-[12.5px]">{r.title}</span>
            {r.resolution ? <span className="chip shrink-0" style={{ fontSize: '0.5625rem' }}>{r.resolution}</span> : null}
            <span className="mono hidden w-[54px] shrink-0 text-right text-[10px] text-faint sm:block">{r.project_key}</span>
            <span className="w-[54px] shrink-0 text-right text-[10px] text-faint">{timeAgo(r.at)}</span>
          </Link>
        ))
      )}
    </Panel>
  );
}
