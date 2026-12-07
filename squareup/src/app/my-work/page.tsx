import Link from 'next/link';
import { listIssues } from '@/lib/model';
import { requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Panel } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'My work' };

export default async function MyWorkPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const { actor: actor, scope } = await requireScope('/my-work');
  const { show } = await searchParams;
  const done = show === 'done';

  // One filter, all three panels. The toggle used to apply only to the first,
  // which made it look like it did nothing (SQ-72).
  const statusCategory: Array<'todo' | 'in_progress' | 'done'> = done ? ['done'] : ['todo', 'in_progress'];
  const [assigned, myClaims, myReported] = await Promise.all([
    listIssues({ scope, assignee: actor.handle, statusCategory, order: 'priority', limit: 200 }),
    listIssues({ scope, claimant: actor.handle, claimed: 'yes', statusCategory, order: 'updated', limit: 100 }),
    listIssues({ scope, reporter: actor.handle, statusCategory, order: 'updated', limit: 50 }),
  ]);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={`@${actor.handle}`}
        title="My work"
        subtitle="Assigned, held and reported by you."
        actions={
          <Link href={`/my-work${done ? '' : '?show=done'}`} className="btn btn-glass">
            {done ? 'Show open' : 'Show done'}
          </Link>
        }
      />
      <div className="space-y-5">
        <Panel title={done ? 'Completed' : 'Assigned to me'} pad={false}>
          <IssueList issues={assigned} showProject empty="Nothing here." />
        </Panel>
        <Panel title="Claims I hold" pad={false} action={<span className="text-[11px] text-faint">release when you stop working</span>}>
          <IssueList issues={myClaims} showProject empty="You hold no claims." emptyHint="Claiming is the lock. Claim before you start so nobody duplicates you." />
        </Panel>
        <Panel title="Reported by me" pad={false}>
          <IssueList issues={myReported} showProject empty="You have not filed anything yet." />
        </Panel>
      </div>
    </div>
  );
}
