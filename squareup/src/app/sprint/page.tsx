import Link from 'next/link';
import { activeOrgSprint, listIssues, orgSprintStats, sprintBurndown, type IssueRow } from '@/lib/model';
import { sprintOverview } from '@/lib/perspective';
import { activeSprintProgress } from '@/lib/sprint-progress';
import { requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { SprintOverview } from '@/components/SprintOverview';
import { SprintBurndown } from '@/components/SprintBurndown';
import { Panel, Stat } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sprint' };

// The tone the sprint cards and Perspective's headline already use, so the same
// sprint reads the same on all three screens.
const SPRINT_TONE = '#29A8E0';

/**
 * What the fleet is working on today, at a global URL.
 *
 * A sprint is stored under a project, so until now the only way to reach one was
 * to pick a project first and open its Sprints tab. The day is worked across
 * every project at once (#95), so "which sprint" was a question nobody asked and
 * everybody had to answer. This is the same set Perspective's Sprints panel
 * shows, given its own page and its own nav entry, with the issues under it.
 *
 * It is deliberately a list, not a board. `/p/{KEY}/board` is the board.
 */
export default async function SprintPage() {
  const { scope } = await requireScope('/sprint');

  const [sprints, issues, orgSprint] = await Promise.all([
    sprintOverview(scope),
    listIssues({ scope, sprint: 'active', order: 'priority', limit: 500 }),
    activeOrgSprint(),
  ]);

  // The cross-project (org) sprint (#270): one sprint whose items span every
  // project. Fetched alongside so its own progress and item list can lead the
  // page, above the per-project sprints that keep running underneath it.
  const [orgStats, orgIssues, orgBurndown] = orgSprint
    ? await Promise.all([
        orgSprintStats(orgSprint.id),
        listIssues({ scope, orgSprint: orgSprint.id, order: 'priority', limit: 1000 }),
        // #270 follow-up: the burndown reads org membership (org_sprint_id) and
        // the org sprint.started event, so it draws the whole timeline's effort.
        sprintBurndown(orgSprint.id),
      ])
    : [null, [] as IssueRow[], null];
  const orgOpen = orgIssues.filter((i) => i.status_category !== 'done');
  const orgDone = orgIssues.filter((i) => i.status_category === 'done');

  // Reuses the rows the cards below are drawn from, so the headline figure and
  // the cards can never disagree.
  const progress = activeSprintProgress(sprints);
  const open = issues.filter((i) => i.status_category !== 'done');
  const done = issues.filter((i) => i.status_category === 'done');
  const held = open.filter(heldNow).length;

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Today"
        title="Sprint"
        subtitle="Every running sprint, across every project. Sprints are stored per project; the day is worked across all of them."
        actions={
          <Link href="/issues?sprint=active&state=all" className="btn btn-glass">
            Filter these
          </Link>
        }
      />

      {orgSprint && (
        <div className="mb-6 space-y-4">
          <Panel
            title={orgSprint.name}
            action={
              <span className="text-[11px] text-faint">
                Org sprint, across every project
                {orgSprint.start_date && orgSprint.end_date
                  ? ` · ${orgSprint.start_date} to ${orgSprint.end_date}`
                  : ''}
              </span>
            }
          >
            {orgSprint.goal && <p className="mb-3 text-[13px] text-dim">{orgSprint.goal}</p>}
            <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat
                label="Complete"
                tone={SPRINT_TONE}
                value={
                  orgStats && orgStats.total > 0 ? (
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="tabular-nums">
                        {Math.round((orgStats.done / orgStats.total) * 100)}%
                      </span>
                      <span className="text-[11px] font-normal tabular-nums text-faint">
                        {orgStats.done} of {orgStats.total} items
                      </span>
                    </span>
                  ) : (
                    <span className="text-[15px] text-dim">No items yet</span>
                  )
                }
              />
              <Stat label="Still open" value={orgOpen.length} />
              <Stat label="Finished" value={orgDone.length} tone="rgb(var(--tone-good))" />
              <Stat
                label="Projects"
                value={new Set(orgIssues.map((i) => i.project_key)).size}
              />
            </div>
            <IssueList
              issues={orgIssues}
              showProject
              empty="No items pulled into this org sprint yet."
              emptyHint="Add items across projects to track the whole timeline's effort here."
            />
          </Panel>
          {orgBurndown && <SprintBurndown burndown={orgBurndown} />}
        </div>
      )}

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat
          label={progress.active > 1 ? `Complete, ${progress.active} sprints` : 'Complete'}
          tone={progress.percent === null ? undefined : SPRINT_TONE}
          value={
            progress.percent === null ? (
              <span className="text-[15px] text-dim">
                {progress.active === 0 ? 'Nothing running' : 'Sprint is empty'}
              </span>
            ) : (
              <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="tabular-nums">{progress.percent}%</span>
                <span className="text-[11px] font-normal tabular-nums text-faint">
                  {progress.done} of {progress.total} {progress.measure}
                </span>
              </span>
            )
          }
        />
        <Stat label="Still open" value={open.length} />
        <Stat label="Held right now" value={held} tone="rgb(var(--tone-claim-ink))" />
        <Stat label="Finished" value={done.length} tone="rgb(var(--tone-good))" />
      </div>

      <div className="mb-5">
        <Panel
          title="Running sprints"
          action={
            <span className="text-[11px] text-faint">
              {progress.active} running, and how the last one ended
            </span>
          }
        >
          <SprintOverview sprints={sprints} />
        </Panel>
      </div>

      {/* Nothing running means both lists are empty for one reason, which the
          panel above has already given. Two more empty panels repeating it read
          as three separate problems. */}
      {progress.active > 0 && (
        <div className="space-y-5">
          <Panel
            title={`Still open (${open.length})`}
            pad={false}
            action={<span className="text-[11px] text-faint">highest priority first</span>}
          >
            <IssueList
              issues={open}
              showProject
              empty="Nothing left open."
              emptyHint="Everything in the running sprints is done."
            />
          </Panel>

          <Panel title={`Finished (${done.length})`} pad={false}>
            <IssueList issues={done} showProject empty="Nothing finished yet." />
          </Panel>
        </div>
      )}
    </div>
  );
}

/**
 * Held, as the API means it: an expired lease stops defending a ticket, so a
 * row that still names a holder is not necessarily held. Counting those would
 * report a busy sprint that nobody is actually working.
 *
 * SQ-800: this used to do the clock math here, against the browser's idea of
 * now and knowing nothing about a holder that had stopped answering. The row
 * carries the answer now, decided on the database clock by the same rule the
 * claim itself uses, so this count and `?claimed=yes` cannot disagree.
 */
function heldNow(issue: IssueRow): boolean {
  return issue.claim_held === true;
}
