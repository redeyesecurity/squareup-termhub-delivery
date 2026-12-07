import { Panel } from '@/components/ui';
import type { Burndown, BurndownVerdict } from '@/lib/burndown';

/**
 * The sprint burndown, drawn from the event stream (SQ-11).
 *
 * ONE data series, on purpose. The classic burndown carries a second scope line
 * beside the remaining line, and at this palette the two nearest hues the brand
 * has separate by a CVD Delta E of 3.6, which is two lines a deuteranopic
 * reader cannot tell apart. Scope changes are annotated on the axis and named
 * underneath instead, which says more than a line could anyway: it says WHICH
 * ticket moved and when.
 *
 * The ideal line is a reference, not a series, so it is a dashed hairline in
 * the same ink as the grid and is labelled where it ends. Nothing here carries
 * meaning in colour alone.
 *
 * Server-rendered SVG with no client component. A `<title>` on each reading
 * gives a real hover readout without shipping a chart library to the browser
 * for a page that already renders on the server.
 */

const W = 720;
const H = 200;
const PAD = { top: 14, right: 54, bottom: 26, left: 40 };
const PLOT_W = W - PAD.left - PAD.right;
const PLOT_H = H - PAD.top - PAD.bottom;

const VERDICT: Record<BurndownVerdict, { label: string; tone: string }> = {
  on_track: { label: 'On track', tone: 'rgb(var(--tone-good-ink))' },
  at_risk: { label: 'At risk', tone: 'rgb(var(--tone-bad-ink))' },
  stalled: { label: 'Stalled', tone: 'rgb(var(--tone-warn-ink))' },
  too_early: { label: 'Too early to call', tone: 'rgb(var(--ink-dim))' },
  finished: { label: 'Finished', tone: 'rgb(var(--tone-good-ink))' },
  empty: { label: 'Nothing in it', tone: 'rgb(var(--ink-faint))' },
};

const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/**
 * Clock time, which is the only part of the stamp a one-day sprint needs, IN
 * THE PROJECT'S ZONE (#195, SQ-1422).
 *
 * Passing the zone matters here more than anywhere else on the page. These
 * labels are the only place a reader can see where the window actually falls,
 * and this component renders on the server, so without a zone they came out in
 * the server's, which is UTC. A Central team fixing its deadline to midnight
 * local would have seen the axis still say 05:00 and reasonably concluded
 * nothing had changed.
 */
const clock = (at: string, tz: string) =>
  new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: tz });

/** ...and the date too, once the sprint spans more than a day. */
const stamp = (at: string, multiDay: boolean, tz: string) =>
  multiDay
    ? `${new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short', timeZone: tz })} ${clock(at, tz)}`
    : clock(at, tz);

export function SprintBurndown({ burndown }: { burndown: Burndown }) {
  const b = burndown;
  const verdict = VERDICT[b.forecast.verdict];
  const tz = b.timezone;
  const unit = b.measure === 'points' ? 'points' : 'items';

  if (b.forecast.verdict === 'empty') {
    return (
      <Panel title="Burndown">
        <p className="text-[13px] text-dim">This sprint holds nothing, so there is nothing to burn down.</p>
      </Panel>
    );
  }

  const t0 = Date.parse(b.startedAt);
  const t1 = Math.max(Date.parse(b.endsAt), Date.parse(b.asOf));
  const multiDay = t1 - t0 > 36 * 3600_000;
  const readings = b.points.filter((p) => p.remaining !== null);
  // The ceiling is the most the sprint ever held, so work arriving mid-sprint
  // pushes the top of the chart up rather than running off it.
  const ceiling = Math.max(b.opening, ...readings.map((p) => p.scope ?? 0), 1);

  const x = (at: string) => PAD.left + ((Date.parse(at) - t0) / Math.max(1, t1 - t0)) * PLOT_W;
  const y = (v: number) => PAD.top + (1 - v / ceiling) * PLOT_H;

  const line = readings.map((p, i) => `${i ? 'L' : 'M'}${x(p.at).toFixed(1)} ${y(p.remaining ?? 0).toFixed(1)}`).join(' ');
  const last = readings[readings.length - 1];
  const idealEnd = b.points[b.points.length - 1];
  // A line that ends on the right-hand edge runs into the ideal line's own
  // label. Near the edge the value flips to the inside; landing on top of the
  // ideal label as well, which is what a sprint that finished everything does,
  // it is dropped, because the headline above the chart already says it.
  const nearEdge = last ? x(last.at) > PAD.left + PLOT_W - 40 : false;
  const endLabelHidden = nearEdge && Math.abs(y(last.remaining ?? 0) - y(idealEnd.ideal)) < 16;

  return (
    <Panel
      title="Burndown"
      action={
        <span className="text-[10px] text-faint">
          reconstructed from the event stream · times in {tz}
        </span>
      }
    >
      <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <p className="display text-xl leading-none">
          {num(b.remaining)} <span className="text-[12px] text-faint">{unit} left of {num(b.scope)}</span>
        </p>
        <p className="text-[12px]" style={{ color: verdict.tone }}>{verdict.label}</p>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto max-h-[300px]"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={
          `Burndown: ${num(b.remaining)} of ${num(b.scope)} ${unit} remaining. ${verdict.label}. ${b.forecast.detail}`
        }
      >
        {/* Recessive frame: the floor and the ceiling, nothing between them. */}
        {[0, ceiling].map((v) => (
          <line
            key={v} x1={PAD.left} x2={PAD.left + PLOT_W} y1={y(v)} y2={y(v)}
            stroke="rgb(var(--hairline))" strokeOpacity={0.18} strokeWidth={1}
          />
        ))}
        <text x={PAD.left - 6} y={y(ceiling) + 4} textAnchor="end" fontSize={10} fill="rgb(var(--ink-faint))">{num(ceiling)}</text>
        <text x={PAD.left - 6} y={y(0) + 4} textAnchor="end" fontSize={10} fill="rgb(var(--ink-faint))">0</text>
        <text x={PAD.left} y={H - 8} fontSize={10} fill="rgb(var(--ink-faint))">{stamp(b.startedAt, multiDay, tz)}</text>
        <text x={PAD.left + PLOT_W} y={H - 8} textAnchor="end" fontSize={10} fill="rgb(var(--ink-faint))">
          {stamp(b.endsAt, multiDay, tz)}
        </text>

        {/* Where work crossed the sprint boundary. Direction is in the label,
            never in the colour. Ticks mark every change, but the delta labels
            are CLUSTERED: events closer than MIN_GAP in x share one net label
            so a busy window shows "+18 (4)" rather than four numbers printed on
            top of each other. Each cluster's title still names every ticket. */}
        {(() => {
          const MIN_GAP = 26;
          const ordered = [...b.scopeChanges].sort((p, q) => Date.parse(p.at) - Date.parse(q.at));
          const clusters: { items: { c: (typeof ordered)[number]; cx: number }[]; lastX: number }[] = [];
          for (const c of ordered) {
            const cx = x(c.at);
            const prev = clusters[clusters.length - 1];
            if (prev && cx - prev.lastX < MIN_GAP) { prev.items.push({ c, cx }); prev.lastX = cx; }
            else clusters.push({ items: [{ c, cx }], lastX: cx });
          }
          return clusters.map((cl, ci) => {
            const net = cl.items.reduce((sum, { c }) => sum + (c.direction === 'in' ? c.amount : -c.amount), 0);
            const labelX = cl.items.reduce((sum, { cx }) => sum + cx, 0) / cl.items.length;
            const title = cl.items
              .map(({ c }) => `${c.key} ${c.direction === 'in' ? 'added to' : 'taken out of'} the sprint at ${stamp(c.at, multiDay, tz)}`)
              .join('\n');
            return (
              <g key={`chg-${ci}`}>
                {cl.items.map(({ c, cx }) => (
                  <line
                    key={`${c.key}-${c.at}`}
                    x1={cx} x2={cx} y1={PAD.top} y2={PAD.top + PLOT_H}
                    stroke="rgb(var(--hairline))" strokeOpacity={0.22} strokeWidth={1} strokeDasharray="2 4"
                  />
                ))}
                <text x={labelX} y={PAD.top - 4} textAnchor="middle" fontSize={9} fill="rgb(var(--ink-faint))">
                  {net >= 0 ? '+' : '-'}{num(Math.abs(net))}{cl.items.length > 1 ? ` (${cl.items.length})` : ''}
                  <title>{title}</title>
                </text>
              </g>
            );
          });
        })()}

        {/* The reference line: where the sprint would be burning evenly. */}
        <line
          x1={x(b.startedAt)} y1={y(b.opening)} x2={x(idealEnd.at)} y2={y(idealEnd.ideal)}
          stroke="rgb(var(--ink-faint))" strokeOpacity={0.7} strokeWidth={1.5} strokeDasharray="5 4"
        />
        <text x={x(idealEnd.at) + 6} y={y(idealEnd.ideal) + 3} fontSize={10} fill="rgb(var(--ink-faint))">ideal</text>

        {/* The one data series. */}
        <path d={line} fill="none" stroke="rgb(var(--tone-claim))" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {last && (
          <>
            <circle cx={x(last.at)} cy={y(last.remaining ?? 0)} r={4} fill="rgb(var(--tone-claim))" />
            {!endLabelHidden && <text
              x={x(last.at) + (nearEdge ? -8 : 8)}
              y={y(last.remaining ?? 0) - 7}
              textAnchor={nearEdge ? 'end' : 'start'}
              fontSize={10} fill="rgb(var(--ink-dim))"
            >
              {num(last.remaining ?? 0)} left
            </text>}
          </>
        )}

        {/* Hit targets, larger than the marks, so a reading is hoverable
            without plotting a dot on every one of forty samples. */}
        {readings.map((p) => (
          <circle key={p.at} cx={x(p.at)} cy={y(p.remaining ?? 0)} r={7} fill="transparent">
            <title>
              {`${stamp(p.at, multiDay, tz)}: ${num(p.remaining ?? 0)} of ${num(p.scope ?? 0)} ${unit} left`}
            </title>
          </circle>
        ))}
      </svg>

      <p className="mt-2 text-[12px] text-dim">{b.forecast.detail}</p>

      {b.scopeChanges.length > 0 && (
        <div className="mt-3">
          <p className="eyebrow mb-1.5" style={{ fontSize: '0.625rem' }}>Scope changed mid-sprint</p>
          <ul className="space-y-1">
            {b.scopeChanges.map((c) => (
              <li key={`${c.key}-${c.at}`} className="flex items-baseline gap-2 text-[12px]">
                <span className="font-mono text-[11px] text-dim">{c.key}</span>
                <span className="min-w-0 flex-1 truncate text-dim">{c.title}</span>
                <span className="text-faint">
                  {c.direction === 'in' ? '+' : '-'}{num(c.amount)} at {stamp(c.at, multiDay, tz)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
