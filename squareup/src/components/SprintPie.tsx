import { sprintShape, type SprintShapeInput, type SprintSegment } from '@/lib/sprint-shape';

/**
 * The four-segment donut beside a sprint's headline percentage (#162).
 *
 * Drawn as SVG arcs rather than a chart library: four numbers do not justify a
 * dependency, and the page is server-rendered so this ships as markup with no
 * client JS at all.
 */

// Semantic, and deliberately NOT the accent hue. Green reads as finished, amber
// as moving, red as stuck, and the neutral says untouched rather than bad,
// because a sprint that has not started yet in the morning is not a problem.
const TONE: Record<SprintSegment['key'], string> = {
  done: '#34D399',
  in_progress: '#29A8E0',
  blocked: '#F87171',
  todo: 'rgb(var(--hairline))',
};

function arc(cx: number, cy: number, r: number, from: number, to: number) {
  // A full circle cannot be drawn as a single arc: start and end coincide and
  // the path collapses to nothing. A sprint that is 100% one segment is the
  // normal end state, so it is special-cased rather than rendered blank.
  const sweep = to - from;
  const p = (a: number) => [
    cx + r * Math.cos((a - 90) * (Math.PI / 180)),
    cy + r * Math.sin((a - 90) * (Math.PI / 180)),
  ];
  const [x1, y1] = p(from);
  const [x2, y2] = p(to);
  return `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${sweep > 180 ? 1 : 0} 1 ${x2} ${y2} Z`;
}

export default function SprintPie({ s, size = 44 }: { s: SprintShapeInput; size?: number }) {
  const shape = sprintShape(s);
  const r = size / 2;
  const parts = shape.segments.filter((x) => x.value > 0);

  // Nothing to weigh: an empty sprint draws as an empty ring, never as a lie
  // about being complete.
  if (shape.total <= 0 || parts.length === 0) {
    return (
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
        <circle cx={r} cy={r} r={r - 1} fill="none"
                stroke="rgb(var(--hairline))" strokeWidth="1" />
      </svg>
    );
  }

  const label = parts.map((p) => `${p.label} ${p.pct}%`).join(', ');

  if (parts.length === 1) {
    return (
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}
           role="img" aria-label={label}>
        <circle cx={r} cy={r} r={r} fill={TONE[parts[0].key]} />
        <circle cx={r} cy={r} r={r * 0.55} fill="rgb(var(--card))" />
      </svg>
    );
  }

  let a = 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}
         role="img" aria-label={label}>
      {parts.map((p) => {
        // Angles come from the RAW value, not the rounded pct, or four
        // roundings drift and leave a hairline gap at the top of the circle.
        const from = a;
        const to = a + (p.value / shape.total) * 360;
        a = to;
        return <path key={p.key} d={arc(r, r, r, from, to)} fill={TONE[p.key]} />;
      })}
      {/* Donut hole, so the card reads as a gauge rather than a wedge of pie. */}
      <circle cx={r} cy={r} r={r * 0.55} fill="rgb(var(--card))" />
    </svg>
  );
}

export function SprintPieLegend({ s }: { s: SprintShapeInput }) {
  const shape = sprintShape(s);
  return (
    <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
      {shape.segments.map((p) => (
        <li key={p.key} className="flex items-center gap-1 text-[10px] text-faint">
          <span aria-hidden style={{
            width: 5, height: 5, borderRadius: 99, background: TONE[p.key],
            display: 'inline-block',
            // The neutral needs an outline or it vanishes on the card ground.
            boxShadow: p.key === 'todo' ? 'inset 0 0 0 1px rgb(var(--hairline))' : undefined,
          }} />
          {p.label}
          <b className="tabular-nums text-[rgb(var(--ink))]">{p.value}</b>
        </li>
      ))}
    </ul>
  );
}
