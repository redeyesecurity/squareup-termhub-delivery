'use client';

import { useState } from 'react';
import { shareMode } from '@/lib/share-window';

export interface ShareLink {
  id: string;
  url: string;
  label: string | null;
  min_seq: string;
  max_seq: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  view_count: string | number;
  last_viewed_at: string | null;
}

/**
 * The link itself is the credential, so it is shown in full and copyable, not
 * hidden behind a prefix like an API key. Anyone holding it reads this room and
 * nothing else, within the window it was minted with. Revoking kills it
 * immediately.
 *
 * Which window that is gets said on the row (SQ-122), because two links to the
 * same room now mean different things and the URL does not say which is which.
 */
export function ShareLinkRow({ link, onRevoke }: { link: ShareLink; onRevoke: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  const dead = Boolean(link.revoked_at) || (link.expires_at ? new Date(link.expires_at) < new Date() : false);
  const frozen = shareMode(link) === 'frozen';

  return (
    <div className={`border-b hairline px-3 py-2.5 last:border-b-0 ${dead ? 'opacity-45' : ''}`}>
      <div className="mb-1.5 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
          {link.label || 'Shared link'}
        </span>
        <span
          className="chip"
          style={
            frozen
              ? { fontSize: '0.5625rem' }
              : { background: 'rgb(var(--tone-good) / 0.14)', borderColor: 'rgb(var(--tone-good) / 0.4)', color: 'rgb(var(--tone-good-ink))', fontSize: '0.5625rem' }
          }
        >
          {frozen ? 'historical' : 'live'}
        </span>
        {Number(link.view_count) > 0 && (
          <span className="chip" style={{ fontSize: '0.5625rem' }}>{link.view_count} views</span>
        )}
        {link.revoked_at && <span className="chip" style={{ fontSize: '0.5625rem' }}>revoked</span>}
      </div>
      {!dead && (
        <div className="flex items-center gap-1.5">
          <code className="sunken mono min-w-0 flex-1 truncate rounded-md px-2 py-1 text-[10px]">{link.url}</code>
          <button
            type="button"
            className="btn btn-glass btn-sm shrink-0"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(link.url);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              } catch {
                setCopied(false);
              }
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
          {onRevoke}
        </div>
      )}
      <p className="mt-1 text-[10px] text-faint">
        {frozen
          ? 'Everything up to when it was shared, and nothing after'
          : Number(link.min_seq) === 0
            ? 'Full history, and keeps updating'
            : 'From when it was shared, and keeps updating'}
        {link.expires_at ? ` · expires ${new Date(link.expires_at).toLocaleDateString()}` : ' · no expiry'}
      </p>
    </div>
  );
}
