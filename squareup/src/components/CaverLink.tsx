'use client';

import { useState } from 'react';

/**
 * "Open in Caver" plus the detection id, on a case linked to a Caver detection
 * (#248). `url` is computed server-side by caverOpenUrl: the specific link
 * Caver sent when there is one, else a fallback built from
 * SQUAREUP_CAVER_API_URL, else null (nothing configured to link to). The id
 * itself is always shown, monospace and copyable, since it is the join key an
 * operator pastes into a Caver search when neither link is available.
 */
export function CaverLink({ url, detectionId }: { url: string | null; detectionId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="chip hover:underline"
          style={{ background: 'rgb(var(--tone-claim) / 0.12)', borderColor: 'rgb(var(--tone-claim) / 0.4)', color: 'rgb(var(--tone-claim-ink))' }}
        >
          Open in Caver &rarr;
        </a>
      ) : null}
      <code className="sunken mono rounded-md px-2 py-0.5 text-[11px] text-dim">{detectionId}</code>
      <button
        type="button"
        className="btn btn-glass btn-sm"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(detectionId);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied ? 'Copied' : 'Copy id'}
      </button>
    </div>
  );
}
