import type { ActivitySeries } from '@/lib/activity-series';

/**
 * Issue activity, read from the event stream (#252).
 *
 * Server-rendered SVG with no client component, the same choice SprintBurndown
 * made and for the same reason: a `<title>` per column gives a real hover
 * readout without shipping a chart library to the browser for a page that
 * already renders on the server.
 *
 * TWO charts, not one axis carrying five series. Opened, closed and reopened
 * answer "is the board filling or clearing", stacked so their combined height
 * is a day's total churn, with the cumulative net line (opened minus closed)
 * laid over its own right-hand scale. Moves by category answer a different
 * question, "where is work sitting", and mixing the two into one stack would
 * double-count: a close is also a move into `done`. Keeping them apart means
 * neither number lies about what it is counting.
 *
 * Colour is never the only signal: every series is named in the legend and
 * every column is hoverable for the exact numbers, the same rule the
 * burndown's CVD note states.
 */

const W = 720;
const MAIN_H = 190;
const MOVE_H = 96;
const PAD = { top: 12, right: 44, bottom: 20, left: 34 };
const PLOT_W = W - PAD.left - PAD.right;
const MAIN_PLOT_H = MAIN_H - PAD.top - PAD.bottom;
const MOVE_PLOT_H = MOVE_H - PAD.top - PAD.bottom;

const MONTHS = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `YYYY-MM-DD` to `Sep 19`, ASCII only. */
function fmt(date: string): string {
  const [, m, d] = date.split('-');
  return `${MONTHS[Number(m)]} ${Number(d)}`;
}

const MOVE_LABEL: Record<'todo' | 'in_progress' | 'waiting' | 'done', string> = {
  todo: 'Todo', in_progress: 'In progress', waiting: 'Waiting', done: 'Done',
};
const MOVE_COLOR: Record<'todo' | 'in_progress' | 'waiting' | 'done', string> = {
  todo: 'rgb(var(--tone-muted))',
  in_progress: 'rgb(var(--tone-claim))',
  waiting: 'rgb(var(--tone-warn))',
  done: 'rgb(var(--tone-good))',
};

function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1">
      {items.map((it) => (
        <span key={it.label} className="flex items-center gap-1.5 text-[11px] text-dim">
          <span className="h-2 w-2 shrink-0 rounded-sm" style={{ background: it.color }} aria-hidden />
          {it.label}
        </span>
      ))}
    </div>
  );
}

export function ActivityChart({ series }: { series: ActivitySeries }) {
  const days = series.days;
  const n = days.length;

  if (n === 0 || days.every((d) => d.opened === 0 && d.closed === 0 && d.reopened === 0
    && d.moves.todo === 0 && d.moves.in_progress === 0 && d.moves.waiting === 0 && d.moves.done === 0)) {
    return <p className="text-[13px] text-dim">Nothing moved in this window.</p>;
  }

  const gap = n > 60 ? 0.6 : n > 20 ? 1.2 : 2.4;
  const barW = (PLOT_W - gap * (n - 1)) / n;
  const cx = (i: number) => PAD.left + i * (barW + gap) + barW / 2;

  // Stacked-bar scale: the tallest single day's total churn, floored at 1 so
  // an all-zero window (caught above) never divides by it.
  const countMax = Math.max(1, ...days.map((d) => d.opened + d.closed + d.reopened));
  const yCount = (v: number) => PAD.top + (1 - v / countMax) * MAIN_PLOT_H;

  // The net line gets its own scale so a small daily churn does not flatten a
  // large cumulative swing, or the reverse. Zero is always in range, so the
  // baseline the line crosses is always drawn.
  const netVals = series.net.length ? series.net : [0];
  const netMin = Math.min(0, ...netVals);
  const netMax = Math.max(0, ...netVals);
  const netSpan = netMax - netMin || 1;
  const yNet = (v: number) => PAD.top + (1 - (v - netMin) / netSpan) * MAIN_PLOT_H;
  const netLine = series.net.map((v, i) => `${i ? 'L' : 'M'}${cx(i).toFixed(1)} ${yNet(v).toFixed(1)}`).join(' ');

  const moveMax = Math.max(1, ...days.map((d) => d.moves.todo + d.moves.in_progress + d.moves.waiting + d.moves.done));
  const yMove = (v: number) => PAD.top + (1 - v / moveMax) * MOVE_PLOT_H;

  const first = days[0];
  const last = days[n - 1];

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <p className="display text-xl leading-none">
          {series.totals.opened} <span className="text-[12px] text-faint">opened</span>
        </p>
        <p className="display text-xl leading-none">
          {series.totals.closed} <span className="text-[12px] text-faint">closed</span>
        </p>
        <p className="display text-xl leading-none">
          {series.totals.reopened} <span className="text-[12px] text-faint">reopened</span>
        </p>
        <p className="text-[12px] text-dim">
          net {series.net[n - 1] >= 0 ? '+' : ''}{series.net[n - 1]}
        </p>
      </div>

      <Legend items={[
        { label: 'Opened', color: 'rgb(var(--tone-claim))' },
        { label: 'Closed', color: 'rgb(var(--tone-good))' },
        { label: 'Reopened', color: 'rgb(var(--tone-bad))' },
        { label: 'Net (opened - closed)', color: 'rgb(var(--ink-faint))' },
      ]} />

      <svg
        viewBox={`0 0 ${W} ${MAIN_H}`}
        className="w-full h-auto max-h-[260px]"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={
          `Issue activity over ${n} days: ${series.totals.opened} opened, ${series.totals.closed} closed, `
          + `${series.totals.reopened} reopened, net ${series.net[n - 1]}.`
        }
      >
        <line x1={PAD.left} x2={PAD.left + PLOT_W} y1={yCount(0)} y2={yCount(0)}
          stroke="rgb(var(--hairline))" strokeOpacity={0.25} strokeWidth={1} />
        <text x={PAD.left - 6} y={yCount(countMax) + 4} textAnchor="end" fontSize={10} fill="rgb(var(--ink-faint))">{countMax}</text>
        <text x={PAD.left - 6} y={yCount(0) + 4} textAnchor="end" fontSize={10} fill="rgb(var(--ink-faint))">0</text>
        <text x={PAD.left} y={MAIN_H - 6} fontSize={10} fill="rgb(var(--ink-faint))">{fmt(first.date)}</text>
        <text x={PAD.left + PLOT_W} y={MAIN_H - 6} textAnchor="end" fontSize={10} fill="rgb(var(--ink-faint))">{fmt(last.date)}</text>

        {/* The zero line for the net scale, dashed like the burndown's ideal
            reference, because it is a reference and not a data series. */}
        <line x1={PAD.left} x2={PAD.left + PLOT_W} y1={yNet(0)} y2={yNet(0)}
          stroke="rgb(var(--ink-faint))" strokeOpacity={0.4} strokeWidth={1} strokeDasharray="3 4" />

        {days.map((d, i) => {
          const x = PAD.left + i * (barW + gap);
          const yOpened = yCount(d.opened);
          const yClosed = yCount(d.opened + d.closed);
          const yReopened = yCount(d.opened + d.closed + d.reopened);
          const title = `${fmt(d.date)}: ${d.opened} opened, ${d.closed} closed, ${d.reopened} reopened`;
          return (
            <g key={d.date}>
              {d.opened > 0 && <rect x={x} y={yOpened} width={barW} height={yCount(0) - yOpened} fill="rgb(var(--tone-claim))" opacity={0.85} rx={0.5} />}
              {d.closed > 0 && <rect x={x} y={yClosed} width={barW} height={yOpened - yClosed} fill="rgb(var(--tone-good))" opacity={0.85} rx={0.5} />}
              {d.reopened > 0 && <rect x={x} y={yReopened} width={barW} height={yClosed - yReopened} fill="rgb(var(--tone-bad))" opacity={0.9} rx={0.5} />}
              {/* Full-height hit target: a thin bar on a 90-day window is not
                  worth hovering a 2px segment on. */}
              <rect x={x} y={PAD.top} width={barW} height={MAIN_PLOT_H} fill="transparent">
                <title>{title}</title>
              </rect>
            </g>
          );
        })}

        <path d={netLine} fill="none" stroke="rgb(var(--ink-faint))" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
        <text x={PAD.left + PLOT_W + 4} y={yNet(series.net[n - 1]) + 3} fontSize={10} fill="rgb(var(--ink-faint))">
          {series.net[n - 1] >= 0 ? '+' : ''}{series.net[n - 1]}
        </text>
      </svg>

      <div className="mt-3">
        <Legend items={(['todo', 'in_progress', 'waiting', 'done'] as const).map((k) => ({ label: MOVE_LABEL[k], color: MOVE_COLOR[k] }))} />
        <svg
          viewBox={`0 0 ${W} ${MOVE_H}`}
          className="w-full h-auto max-h-[130px]"
          preserveAspectRatio="xMidYMid meet"
          role="img"
          aria-label={
            `Moves by category over ${n} days: ${series.totals.moves.todo} todo, `
            + `${series.totals.moves.in_progress} in progress, ${series.totals.moves.waiting} waiting, `
            + `${series.totals.moves.done} done.`
          }
        >
          <line x1={PAD.left} x2={PAD.left + PLOT_W} y1={yMove(0)} y2={yMove(0)}
            stroke="rgb(var(--hairline))" strokeOpacity={0.25} strokeWidth={1} />
          <text x={PAD.left - 6} y={yMove(moveMax) + 4} textAnchor="end" fontSize={9} fill="rgb(var(--ink-faint))">{moveMax}</text>
          <text x={PAD.left - 6} y={yMove(0) + 4} textAnchor="end" fontSize={9} fill="rgb(var(--ink-faint))">0</text>

          {days.map((d, i) => {
            const x = PAD.left + i * (barW + gap);
            const order: Array<'todo' | 'in_progress' | 'waiting' | 'done'> = ['todo', 'in_progress', 'waiting', 'done'];
            let cum = 0;
            const title = `${fmt(d.date)}: ${d.moves.todo} to todo, ${d.moves.in_progress} to in progress, `
              + `${d.moves.waiting} to waiting, ${d.moves.done} to done`;
            return (
              <g key={d.date}>
                {order.map((k) => {
                  const before = cum;
                  cum += d.moves[k];
                  if (d.moves[k] === 0) return null;
                  const yTop = yMove(cum);
                  const yBottom = yMove(before);
                  return <rect key={k} x={x} y={yTop} width={barW} height={yBottom - yTop} fill={MOVE_COLOR[k]} opacity={0.85} rx={0.5} />;
                })}
                <rect x={x} y={PAD.top} width={barW} height={MOVE_PLOT_H} fill="transparent">
                  <title>{title}</title>
                </rect>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
