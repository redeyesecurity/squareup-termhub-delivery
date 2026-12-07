'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ISSUE_COLUMNS, COLUMN_COOKIE, serializeColumns } from '@/lib/issue-columns';

/**
 * Choose which columns the issues list shows (SQ-867).
 *
 * The choice is stored in a COOKIE rather than localStorage, so the server
 * renders the right columns on the first paint. localStorage would mean the
 * server rendering defaults and the client swapping them a moment later, which
 * is a visible flicker on every navigation and a layout shift on a list.
 *
 * Locked columns are not offered. A row with no key and no title is not a
 * narrower view of the board, it is an empty one, and offering the choice
 * invites somebody to make the list useless and not know why.
 */
export function ColumnPicker({ selected }: { selected: string[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [ids, setIds] = useState<Set<string>>(new Set(selected));
  const choosable = ISSUE_COLUMNS.filter((c) => !c.locked);

  function apply(next: Set<string>) {
    setIds(new Set(next));
    // A year, because this is a display preference and re-choosing it every
    // session is the whole complaint the ticket is about. Lax so the cookie
    // survives arriving from a link somebody pasted in a ticket.
    document.cookie =
      `${COLUMN_COOKIE}=${encodeURIComponent(serializeColumns(next))}; path=/; max-age=31536000; samesite=lax`;
    router.refresh();
  }

  return (
    <span className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="btn btn-ghost btn-sm"
        aria-expanded={open}
        aria-haspopup="true"
      >
        Columns
      </button>
      {open && (
        <>
          {/* Click-away. A dropdown that only closes via its own button strands
              itself open behind whatever you click next. */}
          <span className="fixed inset-0 z-10" onClick={() => setOpen(false)} aria-hidden="true" />
          <span className="glass absolute right-0 z-20 mt-1 flex w-[168px] flex-col rounded-lg p-1.5 text-[13px]">
            {choosable.map((c) => {
              const on = ids.has(c.id);
              return (
                <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 row-hover">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => {
                      const next = new Set(ids);
                      if (on) next.delete(c.id);
                      else next.add(c.id);
                      apply(next);
                    }}
                  />
                  <span>{c.label || c.id}</span>
                </label>
              );
            })}
          </span>
        </>
      )}
    </span>
  );
}
