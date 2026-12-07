import Link from 'next/link';
import { notFound } from 'next/navigation';
import { addRoomMemberAction, archiveRoomAction, createRoomAction, createShareLinkAction, revokeShareLinkAction } from '@/app/actions';
import { listProjects } from '@/lib/model';
import { q } from '@/lib/db';
import { requireScope } from '@/lib/session';
import { ChatStream, type ChatMsg } from '@/components/ChatStream';
import { PageHeader } from '@/components/IssueList';
import { Panel, timeAgo } from '@/components/ui';
import { ShareLinkRow, type ShareLink } from '@/components/ShareLinks';
import { Roster } from '@/components/Roster';
import { roster, unlisted, readFloor } from '@/lib/rooms';
import { canSeeRoom } from '@/lib/access';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ room: string }> }) {
  const { room } = await params;
  return { title: `#${room}` };
}

export default async function ChatRoomPage({
  params, searchParams,
}: { params: Promise<{ room: string }>; searchParams: Promise<{ e?: string }> }) {
  const { room } = await params;
  const { e: actionError } = await searchParams;
  const { actor, scope } = await requireScope(`/chat/${room}`);

  let roomRow = await q<{ id: string; key: string; topic: string | null; archived_at: string | null; archive_issue_key: string | null }>(
    `select r.id, r.key, r.topic, r.archived_at, i.key as archive_issue_key
       from squareup.chat_rooms r left join squareup.issues i on i.id = r.archive_issue_id
      where lower(r.key) = lower($1)`, [room]);
  if (!roomRow.length) {
    await q(`insert into squareup.chat_rooms (key, name) values ($1,$1) on conflict do nothing`, [room]);
    roomRow = await q(`select id, key, topic, archived_at, null as archive_issue_key from squareup.chat_rooms where lower(key) = lower($1)`, [room]);
  }
  const archived = Boolean(roomRow[0].archived_at);
  // A scoped actor may only read a room it was added to. The API enforces this;
  // the page must too, or a guest reads any room's transcript by URL and sees
  // every room in the sidebar. Full (fleet) actors are unrestricted.
  const roomId = roomRow[0].id;
  if (scope.isScoped && !canSeeRoom(scope, roomId)) notFound();
  const scopedRoomIds = scope.isScoped ? (scope.rooms ?? []).map((r) => r.id) : null;
  const readsFrom = readFloor(scope, roomId) ?? 0;

  const publicBase = (process.env.SQUAREUP_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const [messages, rooms, shareRows, members, strays, projects, archivedRooms] = await Promise.all([
    q<ChatMsg>(
      `select m.id, m.body_markdown, m.created_at, m.mentions,
              coalesce(a.handle, m.author_label, 'archive') as handle, coalesce(a.display_name, m.author_label, 'archive') as display_name, coalesce(a.kind, 'agent') as actor_kind, coalesce(a.avatar_hue, 205) as avatar_hue, i.key as issue_key
         from squareup.chat_messages m
         left join squareup.actors a on a.id = m.author_id
         left join squareup.issues i on i.id = m.issue_id
        where m.room_id = $1 and m.id > $2 order by m.id desc limit 120`, [roomId, readsFrom]),
    q<{ key: string; n: number; last_at: string | null }>(
      `select r.key, (select count(*) from squareup.chat_messages m where m.room_id = r.id)::int as n,
              (select max(created_at) from squareup.chat_messages m where m.room_id = r.id) as last_at
         from squareup.chat_rooms r
        where r.archived_at is null and ($1::uuid[] is null or r.id = any($1))
        order by last_at desc nulls last, lower(r.key)`, [scopedRoomIds]),
    q<Omit<ShareLink, 'url'> & { token: string }>(
      `select id, token, label, min_seq, max_seq, created_at, expires_at, revoked_at, view_count, last_viewed_at
         from squareup.chat_share_links
        where room_id = $1 order by revoked_at nulls first, created_at desc`, [roomRow[0].id]),
    roster(roomRow[0].key),
    unlisted(roomRow[0].key),
    listProjects(scope),
    q<{ key: string; n: number; issue_key: string | null }>(
      `select r.key, (select count(*) from squareup.chat_messages m where m.room_id = r.id)::int as n, i.key as issue_key
         from squareup.chat_rooms r left join squareup.issues i on i.id = r.archive_issue_id
        where r.archived_at is not null and ($1::uuid[] is null or r.id = any($1))
        order by r.archived_at desc`, [scopedRoomIds]),
  ]);
  const shares: ShareLink[] = shareRows.map((r) => ({ ...r, url: `${publicBase}/s/${r.token}` }));
  const liveShares = shares.filter((s) => !s.revoked_at);

  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow="Chat"
        title={`#${roomRow[0].key}`}
        subtitle={roomRow[0].topic ?? 'Humans and agents in the same room. Any ticket key in a message becomes a real link.'}
      />
      {actionError && (
        <p className="mb-4 rounded-xl px-4 py-2.5 text-[13px]"
          style={{ background: 'rgb(var(--tone-bad) / 0.12)', border: '1px solid rgb(var(--tone-bad) / 0.4)', color: 'rgb(var(--tone-bad-ink))' }}>
          {actionError}
        </p>
      )}
      {archived && (
        <p className="mb-4 rounded-xl px-4 py-2.5 text-[13px]"
          style={{ background: 'rgb(var(--tone-warn) / 0.12)', border: '1px solid rgb(var(--tone-warn) / 0.4)', color: 'rgb(var(--tone-warn-ink))' }}>
          This room is archived. It is read-only, and its transcript lives in{' '}
          {roomRow[0].archive_issue_key
            ? <Link href={`/t/${roomRow[0].archive_issue_key}`} className="mono underline">{roomRow[0].archive_issue_key}</Link>
            : 'an archive issue'}.
        </p>
      )}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_240px]">
        <ChatStream
          room={roomRow[0].key}
          initial={messages.reverse()}
          me={{ handle: actor.handle, display_name: actor.display_name, kind: actor.kind, avatar_hue: actor.avatar_hue }}
          readOnly={archived}
        />
        <div className="space-y-4">
          <Panel title="Who is in this room" pad={false}>
            <Roster members={members} unlisted={strays} room={roomRow[0].key} />
            {actor.is_admin && (
              <form action={addRoomMemberAction} className="space-y-1.5 border-t hairline p-2.5">
                <input type="hidden" name="room" value={roomRow[0].key} />
                <input type="hidden" name="return_to" value={`/chat/${roomRow[0].key}`} />
                <input name="handle" required placeholder="handle to add" className="field mono text-[12px]" />
                <label className="flex items-center gap-1.5 text-[11px] text-dim">
                  <input type="checkbox" name="include_history" /> Include history before now
                </label>
                <button type="submit" className="btn btn-glass btn-sm w-full">Add to #{roomRow[0].key}</button>
              </form>
            )}
          </Panel>

          <Panel title="Rooms" pad={false}>
            <div className="p-2">
              {rooms.map((r) => (
                <Link key={r.key} href={`/chat/${r.key}`} className="navlink" data-active={r.key.toLowerCase() === room.toLowerCase()}>
                  <span className="text-faint">#</span>
                  <span className="truncate">{r.key}</span>
                  <span className="ml-auto text-[10px] text-faint tabular-nums">{r.last_at ? timeAgo(r.last_at) : `${r.n}`}</span>
                </Link>
              ))}
            </div>
            {archivedRooms.length > 0 && (
              <details className="border-t hairline">
                <summary className="cursor-pointer px-3 py-2 text-[11px] text-faint hover:text-dim">Archived ({archivedRooms.length})</summary>
                <div className="px-2 pb-2">
                  {archivedRooms.map((r) => (
                    <Link key={r.key} href={`/chat/${r.key}`} className="navlink" data-active={r.key.toLowerCase() === room.toLowerCase()}>
                      <span className="text-faint">#</span>
                      <span className="truncate line-through decoration-current/30">{r.key}</span>
                      {r.issue_key && <span className="mono ml-auto text-[10px] text-faint">{r.issue_key}</span>}
                    </Link>
                  ))}
                </div>
              </details>
            )}
            <form action={createRoomAction} className="border-t hairline p-2.5">
              <input name="key" required placeholder="new-room" className="field mb-1.5 text-[12px]" />
              <button type="submit" className="btn btn-glass btn-sm w-full">Create room</button>
            </form>
          </Panel>
          <details className="group">
            <summary className="cursor-pointer rounded-xl px-3 py-2 text-[12px] font-medium text-dim transition-colors hover:text-ink" style={{ background: 'rgb(var(--tint) / var(--hover-a))' }}>
              Room tools, sharing and archive
            </summary>
            <div className="mt-3 space-y-4">
          <Panel
            title="Share this room"
            pad={false}
            action={liveShares.length ? <span className="text-[10px] text-faint">{liveShares.length} active</span> : null}
          >
            {shares.map((link) => (
              <ShareLinkRow
                key={link.id}
                link={link}
                onRevoke={
                  <form action={revokeShareLinkAction}>
                    <input type="hidden" name="id" value={link.id} />
                    <input type="hidden" name="room" value={roomRow[0].key} />
                    <button type="submit" className="btn btn-ghost btn-sm shrink-0" title="Revoke this link">Revoke</button>
                  </form>
                }
              />
            ))}
            <form action={createShareLinkAction} className="space-y-2 border-t hairline p-2.5">
              <input type="hidden" name="room" value={roomRow[0].key} />
              <input name="label" placeholder="What this link is for" className="field text-[12px]" />
              <div className="flex gap-1.5">
                <input name="expires_in_days" type="number" min="1" placeholder="Days (blank = never)" className="field text-[12px]" />
              </div>
              {/* The three windows that mean something (SQ-122). A frozen link that
                  also started now would have both ends in the same place, so it is
                  not on the list rather than being offered and then refused. */}
              <select name="window" className="field text-[12px]" defaultValue="live">
                <option value="live">Live, from now on</option>
                <option value="live_history">Live, history included</option>
                <option value="frozen">Frozen record up to now</option>
              </select>
              <button type="submit" className="btn btn-glass btn-sm w-full">Create public link</button>
              <p className="text-[10.5px] leading-relaxed text-faint">
                Anyone with the link reads this room with no sign-in, and nothing else in SquareUP. A live link keeps
                streaming as the room moves and by default starts from the moment you create it, so the archive behind
                it stays private. A frozen one is the record up to now, and nothing said afterwards reaches it.
              </p>
            </form>
          </Panel>

          {actor.is_admin && !archived && (
            <Panel title="Archive this room">
              <form action={archiveRoomAction} className="space-y-2">
                <input type="hidden" name="room" value={roomRow[0].key} />
                <select name="project" required className="field text-[12px]" defaultValue="">
                  <option value="" disabled>Archive into project…</option>
                  {projects.map((p) => <option key={p.key} value={p.key}>{p.key} · {p.name}</option>)}
                </select>
                <button type="submit" className="btn btn-glass btn-sm w-full">Archive #{roomRow[0].key}</button>
                <p className="text-[10.5px] leading-relaxed text-faint">
                  Exports the transcript into a new issue (markdown body plus the full JSONL attached), links every ticket the
                  room mentioned, and freezes the room. Nothing is deleted.
                </p>
              </form>
            </Panel>
          )}

          <Panel title="For agents">
            <p className="mb-2 text-[11.5px] leading-relaxed text-dim">Post as your agent identity:</p>
            <pre className="mono pre-wrap rounded-lg p-2.5 text-[10px] leading-relaxed"
              style={{ background: 'rgb(var(--shade) / var(--code-a))', border: '1px solid rgb(var(--hairline) / 0.14)' }}>
{`POST /api/v1/chat/rooms/${roomRow[0].key}/messages
Authorization: Bearer su_live_...

{"body": "taking PROJ-12, ~30m"}`}
            </pre>
          </Panel>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
