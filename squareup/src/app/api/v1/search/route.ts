import { guard, isResponse, json } from '@/lib/api';
import { q } from '@/lib/db';
import { projectIdList } from '@/lib/access';
import { listIssues } from '@/lib/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const ctx = await guard(req);
  if (isResponse(ctx)) return ctx;
  const term = new URL(req.url).searchParams.get('q')?.trim();
  if (!term) return json({ issues: [], comments: [], messages: [] });

  const visible = projectIdList(ctx.scope);
  const rooms = ctx.scope.isScoped ? (ctx.scope.rooms ?? []) : null;
  const [issues, comments, messages] = await Promise.all([
    listIssues({ scope: ctx.scope, q: term, limit: 50, order: 'updated' }),
    q(`select c.id, c.body_markdown, c.created_at, i.key as issue_key, i.title as issue_title, a.handle
         from squareup.comments c join squareup.issues i on i.id = c.issue_id
         join squareup.actors a on a.id = c.author_id
        where c.body_markdown ilike $1
          ${visible !== null ? 'and i.project_id = any($2::uuid[])' : ''}
        order by c.created_at desc limit 25`,
       visible !== null ? [`%${term}%`, visible] : [`%${term}%`]),
    // Chat search respects both the room list and each room's floor.
    q(`select m.id, m.body_markdown, m.created_at, r.key as room_key, coalesce(a.handle, m.author_label, 'archive') as handle
         from squareup.chat_messages m join squareup.chat_rooms r on r.id = m.room_id
         left join squareup.actors a on a.id = m.author_id
        where m.body_markdown ilike $1
          ${rooms ? 'and exists (select 1 from unnest($2::uuid[], $3::bigint[]) as g(rid, floor) where g.rid = m.room_id and m.id > g.floor)' : ''}
        order by m.id desc limit 25`,
       rooms
         ? [`%${term}%`, rooms.map((r) => r.id), rooms.map((r) => r.minSeq)]
         : [`%${term}%`]),
  ]);
  return json({ query: term, issues, comments, messages });
}
