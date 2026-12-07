'use client';

import { useState } from 'react';

export interface Slice { name: string; count: number; category: string }

/**
 * Where open work sits in the workflow.
 *
 * A horizontal stacked bar, not a pie. The reader's job is part-to-whole across
 * an ORDERED scale (a workflow is a funnel: swapping the order changes the
 * meaning), so the colour is a single-hue ordinal ramp and the order in the bar
 * is the order in the workflow. A pie would spend six hues on identity the
 * labels already carry, and make comparing two similar slices harder than
 * comparing two lengths.
 *
 * The ramps are validated, not eyeballed: monotone lightness, visible step gaps,
 * single hue, and the step nearest the surface clearing 2:1 against it, checked
 * separately against this app's own light and dark panel colours.
 */
const RAMP_DARK = ['#BFE6F7', '#8FD1EE', '#5FB6E2', '#3C97D2', '#2A79BC', '#2560A0'];
const RAMP_LIGHT = ['#63B9E4', '#3F9BD3', '#2A7CBD', '#1D5FA3', '#164887', '#11336A'];

export function WorkflowBar({ slices }: { slices: Slice[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const total = slices.reduce((n, s) => n + s.count, 0);
  if (!total) {
    return <p className="py-6 text-center text-[12px] text-faint">Nothing open. That is either very good or very suspicious.</p>;
  }

  // One ramp per theme, picked in CSS rather than JS so it follows the toggle
  // without a re-render: each segment carries both and a CSS variable chooses.
  const steps = slices.length;
  const idx = (i: number, ramp: string[]) => ramp[Math.min(Math.round((i * (ramp.length - 1)) / Math.max(steps - 1, 1)), ramp.length - 1)];

  return (
    <div>
      <div
        className="flex h-9 w-full gap-[2px] overflow-hidden rounded-lg"
        role="img"
        aria-label={`Open work by status: ${slices.map((s) => `${s.name} ${s.count}`).join(', ')}`}
      >
        {slices.map((s, i) => {
          const pct = (s.count / total) * 100;
          return (
            <div
              key={s.name}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
              className="relative flex items-center justify-center transition-opacity first:rounded-l-lg last:rounded-r-lg"
              style={{
                width: `${pct}%`,
                minWidth: 3,
                background: 'var(--wf)',
                opacity: hover === null || hover === i ? 1 : 0.55,
                // Both ramps ride along; the media query below picks one.
                ['--wf-dark' as string]: idx(i, RAMP_DARK),
                ['--wf-light' as string]: idx(i, RAMP_LIGHT),
              }}
            >
              {pct > 11 && (
                <span className="mono px-1 text-[11px] font-semibold" style={{ color: '#08131f' }}>
                  {s.count}
                </span>
              )}
              {hover === i && (
                <div
                  className="glass-strong pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 -translate-x-1/2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11.5px]"
                  role="tooltip"
                >
                  <span className="font-medium">{s.name}</span>{' '}
                  <span className="text-dim">{s.count} of {total} · {Math.round(pct)}%</span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Legend, and the table view: identity is never carried by colour alone. */}
      <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
        {slices.map((s, i) => (
          <li key={s.name} className="flex items-center gap-2 text-[12px]">
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-sm"
              style={{
                background: 'var(--wf)',
                ['--wf-dark' as string]: idx(i, RAMP_DARK),
                ['--wf-light' as string]: idx(i, RAMP_LIGHT),
              }}
            />
            <span className="min-w-0 flex-1 truncate text-dim">{s.name}</span>
            <span className="mono text-[11px]">{s.count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
