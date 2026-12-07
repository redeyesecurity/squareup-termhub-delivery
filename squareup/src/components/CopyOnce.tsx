'use client';

import { useState } from 'react';

/** A freshly minted secret: shown once, copyable, gone on the next navigation. */
export function CopyOnce({
  value, label = 'New key, shown once', note,
}: { value: string; label?: string; note?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="glass-strong sheen mb-5 rounded-2xl p-4"
      style={{ borderColor: 'rgb(var(--tone-claim) / 0.5)', background: 'rgb(var(--tone-claim) / 0.08)' }}>
      <p className="eyebrow mb-2" style={{ color: 'rgb(var(--tone-claim-ink))' }}>{label}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="mono min-w-0 flex-1 overflow-x-auto rounded-lg px-3 py-2 text-[12px]"
          style={{ background: 'rgb(var(--shade) / var(--code-a))', border: '1px solid rgb(var(--hairline) / 0.16)' }}>
          {value}
        </code>
        <button
          className="btn btn-primary btn-sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopied(true);
              setTimeout(() => setCopied(false), 2200);
            } catch {
              setCopied(false);
            }
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-faint">
        {note ?? 'Only a sha256 hash is stored. Leave this page without copying it and the key is unrecoverable, mint another.'}
      </p>
    </div>
  );
}
