'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { renderMarkdown } from '@/lib/markdown';
import { Avatar, timeAgo } from './ui';

export interface ChatMsg {
  id: number | string;
  body_markdown: string;
  created_at: string;
  handle?: string | null;
  display_name?: string | null;
  actor_kind?: string | null;
  avatar_hue?: number | null;
  issue_key?: string | null;
  mentions?: string[];
}

/**
 * Live room. It renders the server's page of history, then keeps itself current
 * over SSE. Posting goes through the same /api/v1 endpoint agents use, so a
 * human message and an agent message are the same row.
 */
// A Caver detection line ("[CAVER HIGH] ...") or an approval ask ("@human
// approval needed ...") gets a chip so a SOC room reads at a glance (SQ-982).
const SEV_TONE: Record<string, { ink: string; bg: string }> = {
  CRITICAL: { ink: 'var(--tone-bad-ink)', bg: 'var(--tone-bad)' },
  HIGH: { ink: 'var(--tone-warn-ink)', bg: 'var(--tone-warn)' },
  MEDIUM: { ink: 'var(--tone-warn-ink)', bg: 'var(--tone-warn)' },
  LOW: { ink: 'var(--tone-muted)', bg: 'var(--tone-muted)' },
  INFO: { ink: 'var(--tone-muted)', bg: 'var(--tone-muted)' },
};
function socBadge(body: string): { label: string; ink: string; bg: string } | null {
  const sev = body.match(/^\[CAVER (INFO|LOW|MEDIUM|HIGH|CRITICAL)\]/);
  if (sev) { const t = SEV_TONE[sev[1]]; return { label: `Caver ${sev[1].toLowerCase()}`, ink: t.ink, bg: t.bg }; }
  if (/@human approval needed/.test(body)) return { label: 'Approval needed', ink: 'var(--tone-warn-ink)', bg: 'var(--tone-warn)' };
  return null;
}

export function ChatStream({
  room, initial, me, readOnly = false,
}: { room: string; initial: ChatMsg[]; me: { handle: string; display_name: string; kind: string; avatar_hue: number }; readOnly?: boolean }) {
  const [messages, setMessages] = useState<ChatMsg[]>(initial);
  const [text, setText] = useState('');
  const [live, setLive] = useState(false);
  const [sending, setSending] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => setMessages(initial), [initial]);

  useEffect(() => {
    const since = initial.length ? Number(initial[initial.length - 1].id) : 0;
    const src = new EventSource(`/api/v1/chat/rooms/${encodeURIComponent(room)}/stream?since=${since}`);
    src.addEventListener('ready', () => setLive(true));
    src.addEventListener('message', (e) => {
      const msg = JSON.parse((e as MessageEvent).data) as ChatMsg;
      setMessages((prev) => (prev.some((m) => String(m.id) === String(msg.id)) ? prev : [...prev, msg]));
    });
    src.onerror = () => setLive(false);
    return () => src.close();
  }, [room, initial]);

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

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setText('');
    const res = await fetch(`/api/v1/chat/rooms/${encodeURIComponent(room)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
    if (res.ok) {
      const { message } = await res.json();
      setMessages((prev) =>
        prev.some((m) => String(m.id) === String(message.id))
          ? prev
          : [...prev, { ...message, handle: me.handle, display_name: me.display_name, actor_kind: me.kind, avatar_hue: me.avatar_hue }]);
    } else {
      setText(body);
    }
    setSending(false);
  }

  return (
    <div className="glass sheen flex h-[calc(100vh-230px)] min-h-[420px] flex-col rounded-2xl">
      <header className="flex items-center gap-2 border-b hairline px-4 py-2.5">
        <h2 className="display text-[14px]">#{room}</h2>
        <span className="chip" style={
          live
            ? { background: 'rgb(var(--tone-good) / 0.14)', borderColor: 'rgb(var(--tone-good) / 0.4)', color: 'rgb(var(--tone-good-ink))', fontSize: '0.625rem' }
            : { fontSize: '0.625rem' }
        }>
          {live ? 'live' : 'reconnecting'}
        </span>
        <span className="ml-auto text-[11px] text-faint">{messages.length} messages</span>
      </header>

      <div ref={boxRef} className="flex-1 space-y-0.5 overflow-y-auto px-3 py-3">
        {messages.length === 0 && (
          <p className="px-3 py-10 text-center text-[12px] text-faint">
            Nothing here yet. Say something, or let an agent post through the API.
          </p>
        )}
        {messages.map((m, idx) => {
          const prev = messages[idx - 1];
          const grouped = prev && prev.handle === m.handle &&
            new Date(m.created_at).getTime() - new Date(prev.created_at).getTime() < 5 * 60_000;
          return (
            <div key={String(m.id)} className={`flex gap-2.5 rounded-lg px-2 ${grouped ? 'py-0.5' : 'pb-1 pt-2.5'} row-hover`}>
              <div className="w-[26px] shrink-0">
                {!grouped && <Avatar handle={m.handle} name={m.display_name} kind={m.actor_kind} hue={Number(m.avatar_hue ?? 205)} size={26} />}
              </div>
              <div className="min-w-0 flex-1">
                {!grouped && (
                  <div className="mb-0.5 flex items-baseline gap-2">
                    <Link href={`/people/${m.handle}`} className="text-[12.5px] font-medium hover:accent">
                      {m.display_name ?? m.handle}
                    </Link>
                    {m.actor_kind === 'agent' && <span className="chip" style={{ fontSize: '0.5625rem' }}>agent</span>}
                    <span className="text-[10px] text-faint">{timeAgo(m.created_at)}</span>
                    {m.issue_key && (
                      <Link href={`/t/${m.issue_key}`} className="chip mono hover:underline"
                        style={{ background: 'rgb(var(--tone-claim) / 0.14)', borderColor: 'rgb(var(--tone-claim) / 0.4)', color: 'rgb(var(--tone-claim-ink))', fontSize: '0.5625rem' }}>
                        {m.issue_key}
                      </Link>
                    )}
                  </div>
                )}
                {(() => { const b = socBadge(m.body_markdown); return b ? (
                  <span className="chip mb-1 inline-flex" style={{ color: `rgb(${b.ink})`, background: `rgb(${b.bg} / 0.14)`, borderColor: `rgb(${b.bg} / 0.4)`, fontSize: '0.5625rem' }}>{b.label}</span>
                ) : null; })()}
                <div className="prose-su text-[13px]" style={{ lineHeight: 1.55 }}
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(m.body_markdown) }} />
              </div>
            </div>
          );
        })}
        <div ref={endRef} />
      </div>

      {readOnly ? (
        <p className="border-t hairline p-3 text-center text-[11.5px] text-faint">Archived. Read-only.</p>
      ) : (
      <form onSubmit={send} className="flex items-end gap-2 border-t hairline p-3">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(e as unknown as React.FormEvent); } }}
          rows={1}
          placeholder={`Message #${room}. Mention @handles, reference PROJ-12.`}
          className="field max-h-32 flex-1 resize-none text-[13px]"
        />
        <button type="submit" disabled={!text.trim() || sending} className="btn btn-primary">Send</button>
      </form>
      )}
    </div>
  );
}
