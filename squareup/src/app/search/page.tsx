import Link from 'next/link';
import { redirect } from 'next/navigation';
import { q } from '@/lib/db';
import { listIssues } from '@/lib/model';
import { resolveIssueKey } from '@/lib/issue-key';
import { projectIdList } from '@/lib/access';
import { requireScope } from '@/lib/session';
import { IssueList, PageHeader } from '@/components/IssueList';
import { Empty, Markdown, Panel, timeAgo } from '@/components/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Search' };

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { scope } = await requireScope('/search');
  const { q: raw } = await searchParams;
  const term = raw?.trim() ?? '';

  // Typing a bare ticket key is a jump, not a search. Falls through a moved
  // key too (#285): `/t/[key]` is where the alias redirect actually lives,
  // this only has to land there rather than 404 on an old key someone typed
  // from memory or pasted from a stale link.
  if (/^[A-Za-z][A-Za-z0-9]{1,9}-\d+$/.test(term)) {
    const resolved = await resolveIssueKey(term);
    if (resolved) redirect(`/t/${resolved.key}`);
  }

  // Scope the non-issue halves the same way listIssues already scopes issues.
  // A scoped/guest actor must not read comments in projects it cannot see, nor
  // messages in rooms it was not added to (nor history before it was added).
  const visibleProjects = projectIdList(scope);      // null = all, [] = none
  const scopedRoomIds = scope.isScoped ? (scope.rooms ?? []).map((r) => r.id) : null;

  const [issues, comments, messages] = term
    ? await Promise.all([
        listIssues({ scope,  q: term, order: 'updated', limit: 60 }),
        q(`select c.id, c.body_markdown, c.created_at, i.key as issue_key, a.handle
             from squareup.comments c join squareup.issues i on i.id = c.issue_id
             join squareup.actors a on a.id = c.author_id
            where c.body_markdown ilike $1
              and ($2::uuid[] is null or i.project_id = any($2))
            order by c.created_at desc limit 20`, [`%${term}%`, visibleProjects]),
        scope.isScoped
          ? q(`select m.id, m.body_markdown, m.created_at, r.key as room_key, coalesce(a.handle, m.author_label, 'archive') as handle
                 from squareup.chat_messages m
                 join squareup.chat_rooms r on r.id = m.room_id
                 join squareup.chat_room_members mem on mem.room_id = r.id and mem.actor_id = $3
                 left join squareup.actors a on a.id = m.author_id
                where m.body_markdown ilike $1
                  and r.id = any($2::uuid[])
                  and m.id > coalesce(mem.min_seq, 0)
                order by m.id desc limit 20`, [`%${term}%`, scopedRoomIds ?? [], scope.actorId])
          : q(`select m.id, m.body_markdown, m.created_at, r.key as room_key, coalesce(a.handle, m.author_label, 'archive') as handle
                 from squareup.chat_messages m join squareup.chat_rooms r on r.id = m.room_id
                 left join squareup.actors a on a.id = m.author_id
                where m.body_markdown ilike $1 order by m.id desc limit 20`, [`%${term}%`]),
      ])
    : [[], [], []];

  return (
    <div className="animate-rise">
      <PageHeader eyebrow="Search" title={term ? `"${term}"` : 'Search'} subtitle="Issues, comments and chat in one pass." />

      <form action="/search" className="mb-5">
        <input name="q" defaultValue={term} autoFocus placeholder="Search everything, or type PROJ-12 to jump" className="field text-[14px]" />
      </form>

      {!term ? (
        <Panel><Empty title="Type something" hint="A bare ticket key jumps straight to it." /></Panel>
      ) : (
        <div className="space-y-5">
          <Panel title={`Issues (${issues.length})`} pad={false}>
            <IssueList issues={issues} showProject empty="No matching issues." />
          </Panel>

          <Panel title={`Comments (${comments.length})`} pad={false}>
            {comments.length === 0 ? <Empty title="No matching comments." /> : comments.map((cm) => {
              const c = cm as Record<string, unknown>;
              return (
                <div key={String(c.id)} className="border-b hairline px-4 py-3 last:border-b-0">
                  <div className="mb-1 flex items-center gap-2 text-[11px] text-faint">
                    <Link href={`/t/${c.issue_key}`} className="mono accent hover:underline">{String(c.issue_key)}</Link>
                    <span>{String(c.handle)}</span>
                    <span>{timeAgo(c.created_at as string)}</span>
                  </div>
                  <div className="line-clamp-3"><Markdown source={String(c.body_markdown)} /></div>
                </div>
              );
            })}
          </Panel>

          <Panel title={`Chat (${messages.length})`} pad={false}>
            {messages.length === 0 ? <Empty title="No matching messages." /> : messages.map((mm) => {
              const m = mm as Record<string, unknown>;
              return (
                <div key={String(m.id)} className="border-b hairline px-4 py-3 last:border-b-0">
                  <div className="mb-1 flex items-center gap-2 text-[11px] text-faint">
                    <Link href={`/chat/${m.room_key}`} className="accent hover:underline">#{String(m.room_key)}</Link>
                    <span>{String(m.handle ?? 'unknown')}</span>
                    <span>{timeAgo(m.created_at as string)}</span>
                  </div>
                  <div className="line-clamp-3"><Markdown source={String(m.body_markdown)} /></div>
                </div>
              );
            })}
          </Panel>
        </div>
      )}
    </div>
  );
}
