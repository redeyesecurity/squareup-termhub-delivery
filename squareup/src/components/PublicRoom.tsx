'use client';

import { useEffect, useRef, useState } from 'react';
import { renderMarkdown } from '@/lib/markdown';
import type { ShareMode } from '@/lib/share-window';
import { Avatar, timeAgo } from './ui';

interface Msg {
  id: number | string;
  body_markdown: string;
  created_at: string;
  handle?: string | null;
  display_name?: string | null;
  actor_kind?: string | null;
  avatar_hue?: number | null;
  issue_key?: string | null;
}

/**
 * The read-only room behind a share link. It polls rather than holding an SSE
 * connection: an unauthenticated viewer may leave the tab open for a week, and a
 * poll that backs off costs nothing while a held connection is not free.
 * Ticket keys render as plain text here, because a viewer without an account
 * cannot open them and a dead link is worse than no link.
 *
 * A frozen link polls too, but only to finish reading its own window (SQ-122):
 * the first page is 200 messages and a record can be longer than that. Once the
 * server says the window has been read to the end it stops for good, because a
 * frozen link's answer cannot change and a tab left open on one should not go on
 * asking for a week.
 */
export function PublicRoom({
  token, roomKey, topic, initial, mode,
}: { token: string; roomKey: string; topic: string | null; initial: Msg[]; mode: ShareMode }) {
  const frozen = mode === 'frozen';
  const [messages, setMessages] = useState<Msg[]>(initial);
  const [live, setLive] = useState(true);
  const [complete, setComplete] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const cursor = useRef<number>(initial.length ? Number(initial[initial.length - 1].id) : 0);

  useEffect(() => {
    let stopped = false;
    // A frozen link is paging through a window that is already written, so it
    // reads the rest as fast as it arrives rather than backing off toward a
    // minute; a live one is waiting on a room and can afford to.
    const attentive = frozen ? 400 : 5000;
    let delay = attentive;

    const tick = async () => {
      if (stopped) return;
      try {
        const res = await fetch(`/api/share/${encodeURIComponent(token)}/messages?since=${cursor.current}`, {
          cache: 'no-store',
        });
        if (!res.ok) { setLive(false); return; }
        setLive(true);
        const data = await res.json();
        if (data.messages?.length) {
          cursor.current = data.cursor;
          setMessages((prev) => {
            const seen = new Set(prev.map((m) => String(m.id)));
            return [...prev, ...data.messages.filter((m: Msg) => !seen.has(String(m.id)))];
          });
          delay = attentive; // something happened, stay attentive
        } else {
          cursor.current = data.cursor ?? cursor.current;
          delay = frozen ? attentive : Math.min(delay * 1.5, 60000); // quiet room, back off
        }
        // The end of a frozen window. Nothing below it will ever exist, so this
        // is the last request this tab makes.
        if (data.done) { stopped = true; setComplete(true); }
      } catch {
        setLive(false);
        delay = Math.min(delay * 2, 60000);
      } finally {
        if (!stopped) timer = setTimeout(tick, delay);
      }
    };

    let timer = setTimeout(tick, delay);
    const onVisible = () => {
      if (stopped || document.hidden) return;
      delay = attentive;
      clearTimeout(timer);
      timer = setTimeout(tick, 500);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [token, frozen]);

  // Open at the bottom, where the newest messages are. The "only follow if
  // already near the bottom" rule below is right for a room you are reading,
  // and wrong for first paint: on mount you are at the top by definition, so
  // that rule left every room opening on its oldest message.
  const openedRef = useRef(false);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    if (!openedRef.current) {
      openedRef.current = true;
      box.scrollTop = box.scrollHeight;
      return;
    }
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 240;
    if (nearBottom) endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  return (
    <div className="glass sheen flex h-[calc(100vh-190px)] min-h-[420px] flex-col rounded-2xl">
      <header className="flex items-center gap-2 border-b hairline px-4 py-2.5">
        <h2 className="display text-[14px]">#{roomKey}</h2>
        {/* Which link this is, on the link itself, so a viewer knows whether what
            they are reading will move (SQ-122). */}
        <span
          className="chip"
          title={frozen
            ? 'A frozen link: everything up to the moment it was shared, and nothing after.'
            : 'A live link: this keeps updating as the room moves. Nobody here can post.'}
          style={
            !frozen && live
              ? { background: 'rgb(var(--tone-good) / 0.14)', borderColor: 'rgb(var(--tone-good) / 0.4)', color: 'rgb(var(--tone-good-ink))', fontSize: '0.625rem' }
              : { fontSize: '0.625rem' }
          }
        >
          {frozen ? (complete ? 'historical' : 'historical, loading') : live ? 'live' : 'offline'}
        </span>
        {topic && <span className="ml-2 hidden truncate text-[11.5px] text-faint sm:block">{topic}</span>}
        <span className="ml-auto text-[11px] text-faint">{messages.length} messages</span>
      </header>

      <div ref={boxRef} className="flex-1 space-y-0.5 overflow-y-auto px-3 py-3">
        {messages.length === 0 && (
          <p className="px-3 py-10 text-center text-[12px] text-faint">
            {frozen
              ? 'This link was frozen before anything was said in this room.'
              : 'Nothing has been said since this link was shared. It will appear here as it happens.'}
          </p>
        )}
        {messages.map((m, idx) => {
          const prev = messages[idx - 1];
          const grouped =
            prev && prev.handle === m.handle &&
            new Date(m.created_at).getTime() - new Date(prev.created_at).getTime() < 5 * 60_000;
          // Strip the ticket links: a viewer with no account cannot follow them.
          const html = renderMarkdown(m.body_markdown).replace(
            /<a href="\/t\/([^"]+)"[^>]*>([^<]*)<\/a>/g,
            '<span class="mono" style="opacity:.85">$2</span>'
          ).replace(
            /<a href="\/people\/([^"]+)"[^>]*>([^<]*)<\/a>/g,
            '<span style="opacity:.85">$2</span>'
          );
          return (
            <div key={String(m.id)} className={`flex gap-2.5 rounded-lg px-2 ${grouped ? 'py-0.5' : 'pb-1 pt-2.5'}`}>
              <div className="w-[26px] shrink-0">
                {!grouped && (
                  <Avatar handle={m.handle} name={m.display_name} kind={m.actor_kind} hue={Number(m.avatar_hue ?? 205)} size={26} />
                )}
              </div>
              <div className="min-w-0 flex-1">
                {!grouped && (
                  <div className="mb-0.5 flex items-baseline gap-2">
                    <span className="text-[12.5px] font-medium">{m.display_name ?? m.handle ?? 'unknown'}</span>
                    {m.actor_kind === 'agent' && <span className="chip" style={{ fontSize: '0.5625rem' }}>agent</span>}
                    <span className="text-[10px] text-faint">{timeAgo(m.created_at)}</span>
                  </div>
                )}
                <div className="prose-su text-[13px]" style={{ lineHeight: 1.55 }} dangerouslySetInnerHTML={{ __html: html }} />
              </div>
            </div>
          );
        })}
        <div ref={endRef} />
      </div>
    </div>
  );
}
