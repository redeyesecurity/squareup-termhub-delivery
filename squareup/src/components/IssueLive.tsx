'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { holdSettledBy, liveAction } from '@/lib/issue-live';

interface Change { id: string; kind: string; handle: string | null }

const VERB: Record<string, string> = {
  'issue.created': 'created', 'issue.updated': 'edited', 'issue.transitioned': 'moved',
  'issue.claimed': 'claimed', 'issue.released': 'released', 'issue.assigned': 'assigned',
  'issue.commented': 'commented', 'issue.linked': 'linked', 'issue.code_linked': 'attached code',
  'issue.attached': 'attached a file', 'vcs.mentioned': 'a VCS event', 'issue.sprint_changed': 'changed sprint',
  'vcs.issue_intake': 'filed this from a forge issue',
  'chat.message': 'said in chat',
};

/**
 * Is anything on this page half-typed?
 *
 * This gate is the reason the component is more than four lines. Applying an
 * update re-renders the server component, and the edit forms are keyed on the
 * values they were rendered from, so a field somebody else changed remounts the
 * form it lives in and takes an unsaved edit with it. Losing a paragraph of
 * description because a bot moved the priority is a worse page than a stale
 * one, so an update that would land on unsaved work waits to be asked for.
 *
 * defaultValue is what the last render wrote, so this compares against the
 * server's value rather than against page load: saving your edit clears the
 * gate, and so does undoing it.
 */
function hasUnsavedInput(root: HTMLElement): boolean {
  for (const el of root.querySelectorAll('input')) {
    if (el.type === 'hidden' || el.type === 'submit' || el.type === 'button') continue;
    if (el.value !== el.defaultValue) return true;
  }
  for (const el of root.querySelectorAll('textarea')) {
    if (el.value !== el.defaultValue) return true;
  }
  for (const el of root.querySelectorAll('select')) {
    const chosen = el.selectedOptions[0];
    if (chosen && !chosen.defaultSelected) return true;
  }
  return false;
}

function summarise(changes: Change[]): string {
  const last = changes[changes.length - 1];
  const who = last.handle ?? 'somebody';
  const what = VERB[last.kind] ?? last.kind;
  return changes.length === 1 ? `${who} ${what}` : `${who} ${what}, +${changes.length - 1} more`;
}

/**
 * Keeps an open ticket page current (SQ-79).
 *
 * The page is a server component, so this streams no ticket data: it watches
 * one cursor over `squareup.events` and calls router.refresh() when it moves,
 * which re-runs the page's own queries. Every panel stays live without any of
 * them being reimplemented on the client, and a panel added later is live the
 * day it lands rather than the day somebody remembers this file.
 *
 * `cursor` is the value the current render was built from. It comes back down
 * on every refresh, which is how a held update knows it has been applied,
 * including when what applied it was a form submit rather than this component.
 */
export function IssueLive({ issueKey, cursor }: { issueKey: string; cursor: string }) {
  const router = useRouter();
  const [live, setLive] = useState(false);
  const [pending, setPending] = useState<Change[]>([]);
  // The newest cursor already acted on, applied or held. Guards against acting
  // twice on one change: EventSource reconnects on its own and replays from the
  // `since` in the URL, so the same events arrive again after any blip.
  const seenRef = useRef(cursor);

  useEffect(() => {
    const src = new EventSource(`/api/v1/issues/${encodeURIComponent(issueKey)}/stream?since=${encodeURIComponent(cursor)}`);
    src.addEventListener('ready', () => setLive(true));
    src.addEventListener('ping', () => setLive(true));
    src.addEventListener('changed', (e) => {
      const { since, changes } = JSON.parse((e as MessageEvent).data) as { since: string; changes: Change[] };
      setLive(true);
      const root = document.querySelector<HTMLElement>('[data-issue-live-root]');
      const action = liveAction({ since, seen: seenRef.current, editing: !!root && hasUnsavedInput(root) });
      if (action === 'ignore') return;
      seenRef.current = since;
      if (action === 'hold') setPending((prev) => [...prev, ...changes]);
      else router.refresh();
    });
    src.onerror = () => setLive(false);
    return () => src.close();
    // Deliberately keyed on the ticket alone. The cursor prop moves on every
    // refresh, and reopening the stream each time would drop the connection the
    // refresh was for; seenRef carries the position instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueKey]);

  // A render that already includes the held changes clears them, whatever
  // caused it: this component's own refresh, or the redirect after a save.
  useEffect(() => {
    if (holdSettledBy(cursor, seenRef.current)) setPending((prev) => (prev.length ? [] : prev));
  }, [cursor]);

  if (pending.length) {
    return (
      <button
        type="button"
        onClick={() => { setPending([]); router.refresh(); }}
        className="chip hover:underline"
        title="This ticket changed while you were editing. Nothing you have typed is replaced until you ask for it."
        style={{
          background: 'rgb(var(--tone-warn) / 0.14)',
          borderColor: 'rgb(var(--tone-warn) / 0.4)',
          color: 'rgb(var(--tone-warn-ink))',
          fontSize: '0.625rem',
        }}
      >
        {summarise(pending)}, show it
      </button>
    );
  }

  return (
    <span
      className="chip"
      title={live
        ? 'This page updates itself as the ticket changes.'
        : 'Not receiving updates. Reload to be sure of what you are looking at.'}
      style={
        live
          ? { background: 'rgb(var(--tone-good) / 0.14)', borderColor: 'rgb(var(--tone-good) / 0.4)', color: 'rgb(var(--tone-good-ink))', fontSize: '0.625rem' }
          : { fontSize: '0.625rem' }
      }
    >
      {live ? 'live' : 'reconnecting'}
    </span>
  );
}
