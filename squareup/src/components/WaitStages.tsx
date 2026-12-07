'use client';

import { useState } from 'react';
import { alpha } from './ui';

export interface WaitSeriesView {
  stage: string;
  color: string;
  current: number;
  days: Array<{ d: string; count: number }>;
}

/**
 * How much work is waiting on each gate, now and over the window.
 *
 * The number answers "how bad is it right now"; the bars answer "is it building
 * or clearing", which a single number cannot. Bars, not a line: the reader is
 * hunting SPIKES in a daily count, and a bar's height off a shared baseline reads
 * a spike faster than a slope does. The peak bar is drawn solid and its day is
 * named, because the spike is the thing worth seeing. Colour carries the stage
 * identity that the label already states, so it is never the only signal.
 */
export function WaitStages({ stages }: { stages: WaitSeriesView[] }) {
  if (!stages.length) return null;
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {stages.map((s) => <WaitCard key={s.stage} s={s} />)}
    </div>
  );
}

function WaitCard({ s }: { s: WaitSeriesView }) {
  const [hover, setHover] = useState<number | null>(null);
  const short = s.stage.replace(/^Waiting:\s*/, '');
  const max = Math.max(1, ...s.days.map((d) => d.count));
  const peakIdx = s.days.reduce((best, d, i) => (d.count > s.days[best].count ? i : best), 0);
  const peak = s.days[peakIdx];

  // Fixed viewBox, stretched to the card width. Bars share a baseline; a thin
  // gap keeps neighbouring days legible without a grid.
  const n = s.days.length || 1;
  const W = 240, H = 46, gap = 1.4;
  const bw = (W - gap * (n - 1)) / n;

  const fmt = (d: string) => {
    const [, m, day] = d.split('-');
    return `${['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m)]} ${Number(day)}`;
  };

  return (
    <div className="rounded-lg border hairline px-3 py-2.5" style={{ background: alpha(s.color, 0.05) }}>
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[12px] text-dim">
          <span className="h-2 w-2 shrink-0 rounded-sm" style={{ background: s.color }} aria-hidden />
          <span className="truncate">{short}</span>
        </span>
        <span className="display text-[26px] leading-none" style={{ color: s.color }}>{s.current}</span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        height="40"
        preserveAspectRatio="none"
        role="img"
        aria-label={`${s.stage}: ${s.current} now, peak ${peak.count} on ${fmt(peak.d)} over the last ${n} days`}
        style={{ display: 'block' }}
      >
        {s.days.map((d, i) => {
          const h = d.count === 0 ? 0.6 : (d.count / max) * (H - 2);
          const x = i * (bw + gap);
          const isPeak = i === peakIdx && peak.count > 0;
          const lit = hover === i;
          return (
            <rect
              key={d.d}
              x={x}
              y={H - h}
              width={bw}
              height={h}
              rx={0.6}
              fill={s.color}
              opacity={lit ? 1 : isPeak ? 0.92 : d.count === 0 ? 0.16 : 0.5}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
            />
          );
        })}
      </svg>

      <div className="mt-1 flex items-center justify-between text-[10.5px] text-faint">
        <span>{fmt(s.days[0]?.d ?? '')}</span>
        <span className="mono">
          {hover !== null
            ? `${fmt(s.days[hover].d)} · ${s.days[hover].count}`
            : peak.count > 0 ? `peak ${peak.count} · ${fmt(peak.d)}` : 'no waits in window'}
        </span>
        <span>now</span>
      </div>
    </div>
  );
}
