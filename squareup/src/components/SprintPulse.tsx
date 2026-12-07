import { Panel } from '@/components/ui';
import type {
  Contributor, KindSplit, Slice, Pace,
} from '@/lib/sprint-analytics';

/**
 * The sprint pulse: sprint health above the detail lists (#180).
 *
 * Server-rendered, no client component and no chart library, matching
 * SprintBurndown. Every bar is a div with a width, every readout has a
 * `<title>`, and nothing carries meaning in colour alone: each series is
 * labelled in text as well as tinted, so the panels survive both a monochrome
 * print and a colour-vision difference.
 *
 * WHY THE NUMBERS COME FROM EVENTS. Assignment is empty here: 0 of 49 issues in
 * the active sprint carry an assignee and 3 carry a claim, because a claim is a
 * lease that gets released. A leaderboard on either renders blank while looking
 * correct, so these read the activity trail instead. See sprint-analytics.ts.
 */

function Bar({ pct, tone, title }: { pct: number; tone: string; title: string }) {
  return (
    <div
      className="h-[6px] w-full overflow-hidden rounded-full"
      style={{ background: 'rgb(var(--tint) / var(--sunken-a))' }}
      role="img"
      aria-label={title}
    >
      <title>{title}</title>
      <div style={{ width: `${Math.max(pct, pct > 0 ? 2 : 0)}%`, height: '100%', background: tone }} />
    </div>
  );
}

function Readout({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="min-w-0">
      <p className="eyebrow mb-1" style={{ fontSize: '0.625rem' }}>{label}</p>
      <p className="text-[19px] leading-none tabular-nums">{value}</p>
      {hint && <p className="mt-1 text-[11px] text-faint">{hint}</p>}
    </div>
  );
}

/** A dash, not a zero. A null means "not set", and 0 would state a fact nobody entered. */
const num = (n: number | null, digits = 1) =>
  n === null ? <span className="text-faint">&mdash;</span> : n.toFixed(digits);

export function SprintHealth({ pace }: { pace: Pace }) {
  const onPace =
    pace.required === null || pace.velocity === null
      ? null
      : pace.velocity >= pace.required;
  return (
    <Panel title="Sprint health">
      <div className="grid grid-cols-2 gap-5 sm:grid-cols-4">
        <Readout
          label="Complete"
          value={`${pace.completionPct}%`}
          hint={`${pace.donePoints} of ${pace.totalPoints} points`}
        />
        <Readout
          label="Day"
          value={pace.daysElapsed === null ? <span className="text-faint">&mdash;</span>
            : pace.daysTotal ? `${pace.daysElapsed} / ${pace.daysTotal}` : String(pace.daysElapsed)}
          hint={pace.daysLeft === null ? 'no end date set' : `${pace.daysLeft} day${pace.daysLeft === 1 ? '' : 's'} left`}
        />
        <Readout label="Velocity" value={num(pace.velocity)} hint="points per day so far" />
        <Readout
          label="Needed"
          value={num(pace.required)}
          hint={
            pace.required === null ? 'no end date set'
              : pace.daysLeft === 0 ? 'to clear it today'
              : onPace ? 'ahead of the run rate' : 'behind the run rate'
          }
        />
      </div>
      <div className="mt-4">
        <Bar
          pct={pace.completionPct}
          tone="rgb(var(--tone-good))"
          title={`${pace.completionPct}% of points complete`}
        />
      </div>
    </Panel>
  );
}

export function WhoWorked({ people }: { people: Contributor[] }) {
  const top = people.slice(0, 8);
  const max = top[0]?.events ?? 1;
  return (
    <Panel title={`Who moved it (${people.length})`}>
      {top.length === 0 ? (
        <p className="text-[13px] text-dim">
          No recorded activity on this sprint's issues yet.
        </p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {top.map((c) => (
            <div key={c.handle} className="flex items-center gap-3">
              <span className="mono w-[150px] shrink-0 truncate text-xs" title={c.handle}>
                {c.handle}
              </span>
              <span
                className="chip shrink-0"
                style={{ fontSize: '0.625rem' }}
                title={c.kind === 'human' ? 'a person' : 'an agent'}
              >
                {c.kind}
              </span>
              <span className="min-w-0 flex-1">
                <Bar
                  pct={Math.round((c.events / max) * 100)}
                  tone={c.kind === 'human' ? 'rgb(var(--tone-claim))' : 'rgb(var(--su-cyan))'}
                  title={`${c.handle}: ${c.events} actions across ${c.issues} issues`}
                />
              </span>
              <span className="w-[112px] shrink-0 text-right text-[11px] text-faint tabular-nums">
                {c.events} act &middot; {c.issues} iss
              </span>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

function SplitRow({ label, split, unit }: { label: string; split: KindSplit; unit: string }) {
  const total = split.human + split.agent;
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between">
        <span className="eyebrow" style={{ fontSize: '0.625rem' }}>{label}</span>
        <span className="text-[11px] text-faint tabular-nums">
          {total === 0 ? 'nothing recorded' : `${split.human} human / ${split.agent} agent ${unit}`}
        </span>
      </div>
      <div
        className="flex h-[8px] w-full overflow-hidden rounded-full"
        style={{ background: 'rgb(var(--tint) / var(--sunken-a))' }}
        role="img"
        aria-label={`${label}: ${split.humanPct}% human, ${split.agentPct}% agent`}
      >
        <div style={{ width: `${split.humanPct}%`, background: 'rgb(var(--tone-claim))' }}
             title={`human ${split.humanPct}%`} />
        <div style={{ width: `${split.agentPct}%`, background: 'rgb(var(--su-cyan))' }}
             title={`agent ${split.agentPct}%`} />
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-faint tabular-nums">
        <span>human {split.humanPct}%</span>
        <span>agent {split.agentPct}%</span>
      </div>
    </div>
  );
}

export function HumanVsAgent({ activity, points }: { activity: KindSplit; points: KindSplit }) {
  return (
    <Panel title="Human and agent">
      <div className="flex flex-col gap-4">
        <SplitRow label="Activity" split={activity} unit="actions" />
        <SplitRow label="Points closed" split={points} unit="pts" />
      </div>
      <p className="mt-3 text-[11px] leading-relaxed text-faint">
        Points are credited to whoever last moved the ticket to done. A ticket that
        reached done with no recorded transition is counted in neither, rather than
        being guessed into one.
      </p>
    </Panel>
  );
}

export function Breakdown({ title, slices, unitLabel }: {
  title: string; slices: Slice[]; unitLabel: string;
}) {
  const max = slices[0]?.count ?? 1;
  return (
    <Panel title={title}>
      {slices.length === 0 ? (
        <p className="text-[13px] text-dim">Nothing in this sprint.</p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {slices.slice(0, 7).map((s, n) => (
            <div key={s.label} className="flex items-center gap-3">
              <span className="w-[110px] shrink-0 truncate text-[13px] capitalize" title={s.label}>
                {s.label}
              </span>
              <span className="min-w-0 flex-1">
                <Bar
                  pct={Math.round((s.count / max) * 100)}
                  // Position, not hue, carries the ranking: the list is already
                  // sorted, so the ramp is decoration and the numbers are the data.
                  tone={`rgb(var(--su-cyan) / ${Math.max(0.35, 1 - n * 0.11)})`}
                  title={`${s.label}: ${s.count} ${unitLabel}, ${s.points} points`}
                />
              </span>
              <span className="w-[96px] shrink-0 text-right text-[11px] text-faint tabular-nums">
                {s.count} &middot; {s.points} pts
              </span>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}
