import Link from 'next/link';
import { selectSprints, sprintOutcome } from '@/lib/sprint-selection';
import { ProgressBar, alpha } from './ui';
import SprintPie, { SprintPieLegend } from './SprintPie';

export interface SprintLineView {
  sprint_id: string;
  name: string;
  seq: number;
  state: 'active' | 'future' | 'completed';
  goal: string | null;
  end_date: string | null;
  project_key: string;
  project_hue: number;
  total: number;
  done: number;
  in_progress: number;
  blocked: number;
  points: number;
  done_points: number;
  in_progress_points: number;
  blocked_points: number;
}

// The same tones the per-project sprints page uses, so a sprint reads the same
// on both screens.
const TONE: Record<SprintLineView['state'], string> = {
  active: '#29A8E0',
  future: '#7A8AA8',
  completed: '#34D399',
};

// A sprint closed with work still open is the outcome worth noticing, so it
// carries the warning tone rather than the same green as a clean finish.
const OUTCOME_TONE = {
  'all done': '#34D399',
  'left over': '#FF9A3C',
  empty: '#7A8AA8',
} as const;

/**
 * Today's sprints, across every project, and how the last one ended.
 *
 * A sprint is stored under a project, but the day is worked across all of them
 * (#95), so this is the view that matches how the board is actually read. The
 * per-project sprints page stays the detail view and every card links to it.
 *
 * Queued sprints are deliberately absent (#88). Work that has not started moves
 * no number, so listing it made a page about today look busy while saying
 * nothing about it.
 *
 * Progress is measured in POINTS when the sprint has any and issues when it does
 * not, and the label always says which. The two disagree often, a sprint can be
 * 5 of 6 issues done and hold most of its weight in the one that is left, so an
 * unlabelled percentage would be the wrong number half the time.
 */
export function SprintOverview({ sprints }: { sprints: SprintLineView[] }) {
  const { running, previous } = selectSprints(sprints);

  if (!running.length) {
    return (
      <div className="px-1 py-6 text-center">
        <p className="display text-sm text-dim">No sprint is running</p>
        <p className="mt-1 text-xs text-faint">
          Create one on a project&rsquo;s Sprints tab, then start it to put the day on this page.
        </p>
        {previous.length > 0 ? (
          <PreviousLine previous={previous} />
        ) : (
          <p className="mt-3 text-[11px] text-faint">No earlier sprint to report on either.</p>
        )}
      </div>
    );
  }

  return (
    <div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {running.map((s) => <SprintCard key={s.sprint_id} s={s} />)}
      </div>
      {previous.length > 0 ? (
        <PreviousLine previous={previous} />
      ) : (
        <p className="mt-3 text-[11px] text-faint">No earlier sprint to compare against.</p>
      )}
    </div>
  );
}

/**
 * How the sprint before this one ended, one line per project.
 *
 * Deliberately a line and not a card: it is context for today, not a second
 * thing to work on. It reports the STATE and the COUNTS separately, because
 * completing a sprint moves its unfinished issues on rather than finishing
 * them, so "completed" on its own would read as "everything got done".
 */
function PreviousLine({ previous }: { previous: SprintLineView[] }) {
  return (
    <div className="mt-3 border-t hairline pt-2">
      <p className="mb-1 text-[10px] uppercase tracking-wide text-faint">Previous sprint</p>
      <ul className="flex flex-col gap-1">
        {previous.map((s) => {
          const outcome = sprintOutcome(s);
          const tone = OUTCOME_TONE[outcome];
          const left = s.total - s.done;
          return (
            <li key={s.sprint_id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-faint">
              <Link
                href={`/p/${s.project_key}/sprints/${s.sprint_id}`}
                className="accent break-words hover:underline"
              >
                {s.project_key} {s.name}
              </Link>
              <span
                className="chip shrink-0"
                style={{ background: alpha(tone, 0.14), borderColor: alpha(tone, 0.33), color: tone }}
              >
                {s.state === 'completed' ? 'closed' : s.state}
              </span>
              <span className="tabular-nums">
                {s.done} of {s.total} issues done
              </span>
              {outcome === 'left over' && (
                <span className="tabular-nums" style={{ color: OUTCOME_TONE['left over'] }}>
                  {left} carried over
                </span>
              )}
              {outcome === 'all done' && <span>everything finished</span>}
              {outcome === 'empty' && <span>held nothing</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function SprintCard({ s }: { s: SprintLineView }) {
  const tone = TONE[s.state];
  const active = s.state === 'active';
  // Points carry the real weight when a sprint is estimated; fall back to issue
  // count when nothing is pointed, and say which one is on screen.
  const byPoints = s.points > 0;
  const value = byPoints ? s.done_points : s.done;
  const total = byPoints ? s.points : s.total;
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;

  return (
    <Link
      href={`/p/${s.project_key}/sprints/${s.sprint_id}`}
      className="block rounded-lg border hairline px-3 py-2.5 row-hover"
      style={active ? { background: alpha(tone, 0.06), borderColor: alpha(tone, 0.3) } : undefined}
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        <span
          className="chip shrink-0"
          style={{
            background: `hsl(${s.project_hue} 70% 55% / 0.2)`,
            color: `hsl(${s.project_hue} 80% 70%)`,
            borderColor: `hsl(${s.project_hue} 70% 55% / 0.35)`,
          }}
        >
          {s.project_key}
        </span>
        <span
          className="chip shrink-0"
          style={{ background: alpha(tone, active ? 0.16 : 0.1), borderColor: alpha(tone, 0.33), color: tone }}
        >
          {active && (
            <span
              className="claim-live"
              style={{ width: 5, height: 5, borderRadius: 99, background: tone }}
              aria-hidden
            />
          )}
          {s.state}
        </span>
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-faint">{pct}%</span>
      </div>

      <p className="display break-words text-[14px] leading-snug">{s.name}</p>
      {s.goal && <p className="mt-0.5 break-words text-[11.5px] leading-snug text-dim">{s.goal}</p>}

      <div className="mb-1.5 mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11px] text-faint">
        <span className="tabular-nums">
          <b className="text-[12px] text-[rgb(var(--ink))]">{s.done}</b> of {s.total} issues
        </span>
        {byPoints && (
          <span className="tabular-nums">
            <b className="text-[12px] text-[rgb(var(--ink))]">{s.done_points}</b> of {s.points} points
          </span>
        )}
        {s.in_progress > 0 && <span className="tabular-nums">{s.in_progress} in flight</span>}
      </div>

      {/* The bar says how far along the sprint is; the pie says what the REST
          of it is made of. One percentage cannot tell "nothing has landed yet"
          apart from "nothing has been started", and a PM owes those opposite
          responses. CAVER read 0% on 2026-08-30 with 32 of its 64 points
          already in flight (#162). */}
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <ProgressBar value={value} total={total} tone={tone} />
          <p className="mt-1 text-[10px] text-faint">by {byPoints ? 'points' : 'issue count'}</p>
        </div>
        <SprintPie s={s} />
      </div>
      <SprintPieLegend s={s} />
    </Link>
  );
}
