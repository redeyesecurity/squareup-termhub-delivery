import { requireScope } from '@/lib/session';
import { listPendingActions } from '@/lib/pending-actions';
import { listIssues } from '@/lib/model';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Panel, Empty } from '@/components/ui';
import { ApprovalsQueue } from '@/components/ApprovalsQueue';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Approvals' };

/** listIssues' own ceiling. Reaching it is said on the page, never hidden. */
const NEEDS_HUMAN_CAP = 500;

/**
 * The on-call view (SQ-1001, part of SQ-982): every consequential action across
 * every case that is still waiting for a human. This is where a 24x7 SOC
 * operator approves or denies what the agents have asked to do.
 *
 * Below it, every open ticket handed to a person (#341): team = humans, the set
 * behind Perspective's "Needs a human" rows, uncapped there and listed in full
 * here. Clearing one is handing it off (team off humans) or closing it. Scoped
 * like every other list, so an actor sees only the projects it can read.
 */
export default async function ActionsPage() {
  const { actor, scope } = await requireScope('/actions');
  const [pending, needsHuman] = await Promise.all([
    listPendingActions(),
    listIssues({
      scope, team: 'humans', statusCategory: ['todo', 'in_progress'],
      order: 'priority', limit: NEEDS_HUMAN_CAP,
    }),
  ]);
  const capped = needsHuman.length >= NEEDS_HUMAN_CAP;
  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="SOC"
        title="Approvals"
        subtitle="Consequential actions awaiting a human decision, oldest first, then every open ticket handed to a person."
      />
      <Panel title={`Pending (${pending.length})`}>
        {pending.length === 0 ? (
          <Empty
            title="Nothing awaiting approval"
            hint="When an operator asks to isolate a host, block an account, close a case or run a playbook, it waits here for a human to approve or deny."
          />
        ) : (
          <ApprovalsQueue pending={pending as never} me={{ handle: actor.handle, kind: actor.kind }} />
        )}
      </Panel>
      <Panel className="mt-5" title={`Needs a human (${capped ? `${NEEDS_HUMAN_CAP}+` : needsHuman.length})`}>
        <IssueList
          issues={needsHuman}
          showProject
          empty="Nothing is waiting on a person"
          emptyHint="A ticket lands here when it is handed to the humans team. Clear it by handing it back (change the team) or closing it."
        />
        {capped ? (
          <p className="mt-3 text-xs text-faint">
            Showing the first {NEEDS_HUMAN_CAP} by priority. More are open: filter the issues list by team humans to see the rest.
          </p>
        ) : null}
      </Panel>
    </div>
  );
}
